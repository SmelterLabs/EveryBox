import React, { useEffect, useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import {
  AlertTriangle,
  CalendarClock,
  CalendarDays,
  CalendarPlus,
  CalendarX,
  Check,
  Forward,
  MapPin,
  Sparkles,
  Users,
  Video
} from 'lucide-react-native'
import { hexToRgba, type EveryBoxThemeTokens } from '@everybox/shared'
import type { MobileCalendarItem, MobileImplicitEvent, MobileInvite } from '../data/demoData'
import {
  formatTimeRange,
  inviteWindow,
  isInviteCancelled,
  localConflicts,
  myInviteResponse,
  parseRecipients,
  type InviteResponse
} from '../data/calendarLogic'
import { useMobileStore } from '../store/useMobileStore'
import { SheetModal } from './calendar/SheetModal'
import { WhenPicker, rangeFromWhen, whenFromRange, type WhenValue } from './calendar/WhenPicker'

interface Clash {
  id: string
  title: string
  startAt: number
  endAt: number
}

function clashText(clashes: Clash[]): string {
  const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const first = clashes[0]
  const lead = `${first.title} (${time(first.startAt)} – ${time(first.endAt)})`
  if (clashes.length === 1) return `Overlaps ${lead}`
  return `Overlaps ${lead} and ${clashes.length - 1} more`
}

const RESPONSES: Array<{ key: InviteResponse; label: string; busy: string; done: string }> = [
  { key: 'accepted', label: 'Accept', busy: 'Accepting…', done: 'Accepted' },
  { key: 'tentative', label: 'Maybe', busy: 'Saving…', done: 'Maybe' },
  { key: 'declined', label: 'Decline', busy: 'Declining…', done: 'Declined' }
]

/**
 * A meeting invite inside a message: what and when, whether it clashes with the calendar, and the
 * actions this account can take on it. Which actions appear is decided where the invite was
 * synced from, so nothing is offered that cannot be carried out.
 */
export const InviteCard: React.FC<{
  threadId: string
  messageId: string
  invite: MobileInvite
  accountEmail: string
  theme: EveryBoxThemeTokens
}> = ({ threadId, messageId, invite, accountEmail, theme }) => {
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const respondToInvite = useMobileStore((s) => s.respondToInvite)
  const removeCancelledInvite = useMobileStore((s) => s.removeCancelledInvite)
  const loadInviteConflicts = useMobileStore((s) => s.loadInviteConflicts)

  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [remoteClashes, setRemoteClashes] = useState<Clash[] | null>(null)
  const [proposeOpen, setProposeOpen] = useState(false)
  const [forwardOpen, setForwardOpen] = useState(false)
  const [done, setDone] = useState<string | null>(null)

  const cancelled = isInviteCancelled(invite)
  const window = useMemo(() => inviteWindow(invite), [invite])
  const response = myInviteResponse(invite, accountEmail)
  const past = window.endAt < Date.now()

  // Clashes found on this device show at once; the desktop's answer, which covers every account it
  // shares and dates this device has not synced, replaces them when it arrives
  const localClashes = useMemo<Clash[]>(
    () =>
      cancelled || response === 'declined'
        ? []
        : localConflicts<MobileCalendarItem>({ ...window, allDay: invite.allDay }, calendarEvents, {
            summary: invite.summary,
            calendarEventId: invite.calendarEventId
          }),
    [cancelled, response, window, invite.allDay, invite.summary, invite.calendarEventId, calendarEvents]
  )
  useEffect(() => {
    let live = true
    setRemoteClashes(null)
    if (cancelled || past) return
    void loadInviteConflicts(threadId, messageId).then((list) => {
      if (live && list) setRemoteClashes(list)
    })
    return () => {
      live = false
    }
    // Asked again when the calendar changes, so an accepted or moved meeting updates the warning
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, messageId, cancelled, past, invite.startIso, invite.endIso, calendarEvents.length])
  const clashes = response === 'declined' || cancelled ? [] : remoteClashes ?? localClashes

  const run = async (key: string, action: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    if (busy) return
    setBusy(key)
    setError(null)
    const res = await action()
    setBusy(null)
    if (res.ok) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    else setError(res.error || 'That did not work. Try again.')
  }

  const organizer = invite.organizerName || invite.organizerEmail
  const meetingHost = invite.meetingUrl?.match(/^https:\/\/(?:[^@/?#]*@)?([^:/?#]+)/i)?.[1]
  const tint = cancelled ? theme.danger : theme.accent

  return (
    <View
      style={[styles.card, { backgroundColor: theme.bgElevated, borderColor: hexToRgba(tint, 0.45) }]}
      accessibilityLabel={`${cancelled ? 'Cancelled meeting' : 'Meeting invite'}: ${invite.summary}`}
    >
      <View style={styles.headRow}>
        <View style={[styles.iconWrap, { backgroundColor: cancelled ? theme.dangerSoft : theme.accentSoft }]}>
          {cancelled ? (
            <CalendarX size={18} color={theme.danger} />
          ) : (
            <CalendarDays size={18} color={theme.accentText} />
          )}
        </View>
        <View style={styles.headText}>
          <Text style={[styles.kicker, { color: cancelled ? theme.danger : theme.accentText }]}>
            {cancelled ? 'MEETING CANCELLED' : 'MEETING INVITE'}
          </Text>
          <Text
            style={[
              styles.title,
              { color: theme.textPrimary, textDecorationLine: cancelled ? 'line-through' : 'none' }
            ]}
          >
            {invite.summary}
          </Text>
        </View>
      </View>

      <Text style={[styles.when, { color: theme.textPrimary }]}>
        {formatTimeRange(window.startAt, window.endAt, invite.allDay)}
      </Text>

      <View style={styles.metaBlock}>
        {Boolean(invite.location) && (
          <View style={styles.metaRow}>
            <MapPin size={14} color={theme.textMuted} />
            <Text style={[styles.meta, { color: theme.textSecondary }]}>{invite.location}</Text>
          </View>
        )}
        {Boolean(organizer) && (
          <View style={styles.metaRow}>
            <Users size={14} color={theme.textMuted} />
            <Text style={[styles.meta, { color: theme.textSecondary }]}>
              From {organizer}
              {invite.attendeeCount > 0
                ? ` · ${invite.attendeeCount} ${invite.attendeeCount === 1 ? 'guest' : 'guests'}`
                : ''}
            </Text>
          </View>
        )}
      </View>

      {invite.calendarMismatch && !cancelled && (
        <View style={[styles.notice, { backgroundColor: theme.amberSoft }]}>
          <AlertTriangle size={15} color={theme.amber} />
          <Text style={[styles.noticeText, { color: theme.textPrimary }]}>
            This email's meeting link or organizer does not match the event on your calendar. Check with the organizer
            before answering.
          </Text>
        </View>
      )}

      {clashes.length > 0 && (
        <View style={[styles.notice, { backgroundColor: theme.amberSoft }]} accessibilityRole="alert">
          <AlertTriangle size={15} color={theme.amber} />
          <Text style={[styles.noticeText, { color: theme.textPrimary }]}>{clashText(clashes)}</Text>
        </View>
      )}
      {clashes.length === 0 && !cancelled && !past && !invite.allDay && response !== 'declined' && (
        <View style={styles.metaRow}>
          <Check size={14} color={theme.success} />
          <Text style={[styles.meta, { color: theme.textSecondary }]}>No conflicts on your calendar</Text>
        </View>
      )}

      {cancelled && invite.removedFromCalendar && (
        <View style={styles.metaRow}>
          <Check size={14} color={theme.success} />
          <Text style={[styles.meta, { color: theme.textSecondary }]}>Removed from your calendar</Text>
        </View>
      )}

      {invite.canRsvp && (
        <View style={styles.rsvpRow}>
          {RESPONSES.map((r) => {
            const chosen = response === r.key
            return (
              <Pressable
                key={r.key}
                onPress={() => void run(r.key, () => respondToInvite(threadId, messageId, r.key))}
                disabled={Boolean(busy)}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen, disabled: Boolean(busy) }}
                accessibilityLabel={chosen ? `${r.done}. Tap to send this answer again.` : r.label}
                style={[
                  styles.rsvpBtn,
                  {
                    backgroundColor: chosen ? theme.accentBtn : theme.bgMain,
                    borderColor: chosen ? theme.accentBtn : theme.borderStrong,
                    opacity: busy && busy !== r.key ? 0.5 : 1
                  }
                ]}
              >
                {chosen && busy !== r.key && <Check size={14} color={theme.onPrimary} />}
                <Text style={[styles.rsvpText, { color: chosen ? theme.onPrimary : theme.textPrimary }]}>
                  {busy === r.key ? r.busy : chosen ? r.done : r.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      )}

      {invite.canRemoveCancelled && (
        <Pressable
          onPress={() => void run('remove', () => removeCancelledInvite(threadId, messageId))}
          disabled={Boolean(busy)}
          accessibilityRole="button"
          style={[styles.wideBtn, { backgroundColor: theme.dangerSoft, opacity: busy ? 0.6 : 1 }]}
        >
          <CalendarX size={16} color={theme.danger} />
          <Text style={[styles.wideBtnText, { color: theme.danger }]}>
            {busy === 'remove' ? 'Removing…' : 'Remove from calendar'}
          </Text>
        </Pressable>
      )}

      {(invite.canProposeNewTime || invite.canForward || (meetingHost && !cancelled)) && (
        <View style={styles.secondaryRow}>
          {invite.canProposeNewTime && (
            <Pressable
              onPress={() => setProposeOpen(true)}
              accessibilityRole="button"
              style={[styles.secondaryBtn, { borderColor: theme.borderStrong }]}
            >
              <CalendarClock size={15} color={theme.textPrimary} />
              <Text style={[styles.secondaryText, { color: theme.textPrimary }]}>Propose new time</Text>
            </Pressable>
          )}
          {invite.canForward && (
            <Pressable
              onPress={() => setForwardOpen(true)}
              accessibilityRole="button"
              style={[styles.secondaryBtn, { borderColor: theme.borderStrong }]}
            >
              <Forward size={15} color={theme.textPrimary} />
              <Text style={[styles.secondaryText, { color: theme.textPrimary }]}>Forward invite</Text>
            </Pressable>
          )}
          {meetingHost && !cancelled && (
            <Pressable
              onPress={() => void Linking.openURL(invite.meetingUrl!).catch(() => setError('Could not open the meeting link.'))}
              accessibilityRole="button"
              style={[styles.secondaryBtn, { borderColor: theme.borderStrong }]}
            >
              <Video size={15} color={theme.textPrimary} />
              <Text numberOfLines={1} style={[styles.secondaryText, { color: theme.textPrimary }]}>
                Join on {meetingHost}
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
      {done && !error && (
        <View style={styles.metaRow} accessibilityLiveRegion="polite">
          <Check size={14} color={theme.success} />
          <Text style={[styles.meta, { color: theme.textSecondary }]}>{done}</Text>
        </View>
      )}

      <ProposeTimeSheet
        visible={proposeOpen}
        theme={theme}
        threadId={threadId}
        messageId={messageId}
        invite={invite}
        onClose={() => setProposeOpen(false)}
        onDone={setDone}
      />
      <ForwardInviteSheet
        visible={forwardOpen}
        theme={theme}
        threadId={threadId}
        messageId={messageId}
        invite={invite}
        onClose={() => setForwardOpen(false)}
        onDone={setDone}
      />
    </View>
  )
}

const ProposeTimeSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  threadId: string
  messageId: string
  invite: MobileInvite
  onClose: () => void
  onDone: (message: string) => void
}> = ({ visible, theme, threadId, messageId, invite, onClose, onDone }) => {
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const proposeInviteNewTime = useMobileStore((s) => s.proposeInviteNewTime)
  const original = useMemo(() => inviteWindow(invite), [invite])
  const [when, setWhen] = useState<WhenValue>(() => whenFromRange(original.startAt, original.endAt, false))
  const [comment, setComment] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) return
    setWhen(whenFromRange(original.startAt, original.endAt, false))
    setComment('')
    setSending(false)
    setError(null)
  }, [visible, original])

  const proposed = rangeFromWhen(when)
  const unchanged = proposed.startAt === original.startAt && proposed.endAt === original.endAt
  const inPast = proposed.startAt < Date.now()
  const clashes = useMemo(
    () =>
      localConflicts<MobileCalendarItem>(proposed, calendarEvents, {
        summary: invite.summary,
        calendarEventId: invite.calendarEventId
      }),
    // Start and end are the values that matter; `proposed` is a new object on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [proposed.startAt, proposed.endAt, calendarEvents, invite.summary, invite.calendarEventId]
  )
  const canSend = !unchanged && !inPast && !sending

  const send = async (): Promise<void> => {
    if (!canSend) return
    setSending(true)
    setError(null)
    const res = await proposeInviteNewTime(threadId, messageId, { ...proposed, comment: comment.trim() || undefined })
    setSending(false)
    if (res.ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      onDone(`New time sent to ${invite.organizerName || invite.organizerEmail || 'the organizer'}`)
      onClose()
    } else {
      setError(res.error || 'The proposal could not be sent.')
    }
  }

  return (
    <SheetModal visible={visible} title="Propose a new time" theme={theme} onClose={onClose}>
      <Text style={[styles.sheetLead, { color: theme.textSecondary }]}>
        {invite.summary} is set for {formatTimeRange(original.startAt, original.endAt, invite.allDay)}.{' '}
        {invite.organizerName || invite.organizerEmail || 'The organizer'} decides whether to move it.
      </Text>

      <WhenPicker value={when} onChange={setWhen} theme={theme} allowAllDay={false} />

      <View style={[styles.proposedBox, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
        <Text style={[styles.proposedLabel, { color: theme.textMuted }]}>YOU ARE PROPOSING</Text>
        <Text style={[styles.proposedWhen, { color: theme.textPrimary }]}>
          {formatTimeRange(proposed.startAt, proposed.endAt, false)}
        </Text>
        {clashes.length > 0 ? (
          <View style={styles.metaRow}>
            <AlertTriangle size={14} color={theme.amber} />
            <Text style={[styles.meta, { color: theme.textPrimary }]}>{clashText(clashes)}</Text>
          </View>
        ) : (
          <View style={styles.metaRow}>
            <Check size={14} color={theme.success} />
            <Text style={[styles.meta, { color: theme.textSecondary }]}>You are free then</Text>
          </View>
        )}
      </View>

      <TextInput
        value={comment}
        onChangeText={setComment}
        placeholder="Add a note to the organizer (optional)"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Note to the organizer"
        multiline
        maxLength={1000}
        style={[
          styles.input,
          styles.noteInput,
          { borderColor: theme.borderStrong, backgroundColor: theme.bgMain, color: theme.textPrimary }
        ]}
      />

      {(inPast || error) && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error || 'Pick a time that has not passed yet.'}
        </Text>
      )}

      <Pressable
        onPress={() => void send()}
        disabled={!canSend}
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSend }}
        style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: canSend ? 1 : 0.5 }]}
      >
        <Text style={[styles.primaryText, { color: theme.onPrimary }]}>
          {sending ? 'Sending…' : unchanged ? 'Pick a different time' : 'Send proposal'}
        </Text>
      </Pressable>
    </SheetModal>
  )
}

const ForwardInviteSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  threadId: string
  messageId: string
  invite: MobileInvite
  onClose: () => void
  onDone: (message: string) => void
}> = ({ visible, theme, threadId, messageId, invite, onClose, onDone }) => {
  const forwardInvite = useMobileStore((s) => s.forwardInvite)
  const [to, setTo] = useState('')
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) return
    setTo('')
    setNote('')
    setSending(false)
    setError(null)
  }, [visible])

  const recipients = useMemo(() => parseRecipients(to), [to])
  const canSend = recipients.valid.length > 0 && recipients.invalid.length === 0 && !sending
  const window = inviteWindow(invite)

  const send = async (): Promise<void> => {
    if (!canSend) return
    setSending(true)
    setError(null)
    const res = await forwardInvite(threadId, messageId, { to: recipients.valid, note: note.trim() || undefined })
    setSending(false)
    if (res.ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      onDone(`Invite forwarded to ${recipients.valid.length === 1 ? recipients.valid[0] : `${recipients.valid.length} people`}`)
      onClose()
    } else {
      setError(res.error || 'The invite could not be forwarded.')
    }
  }

  const input = { borderColor: theme.borderStrong, backgroundColor: theme.bgMain, color: theme.textPrimary }

  return (
    <SheetModal visible={visible} title="Forward invite" theme={theme} onClose={onClose}>
      <Text style={[styles.sheetLead, { color: theme.textSecondary }]}>
        {invite.summary} · {formatTimeRange(window.startAt, window.endAt, invite.allDay)}. The meeting is sent as a
        calendar invite the recipient can add to their own calendar.
      </Text>

      <TextInput
        value={to}
        onChangeText={setTo}
        placeholder="To: name@example.com, another@example.com"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Recipients"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        autoFocus
        style={[styles.input, input]}
      />
      {recipients.invalid.length > 0 && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {recipients.invalid.length === 1
            ? `"${recipients.invalid[0]}" is not an email address.`
            : `${recipients.invalid.length} entries are not email addresses.`}
        </Text>
      )}

      <TextInput
        value={note}
        onChangeText={setNote}
        placeholder="Add a note (optional)"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Note"
        multiline
        maxLength={2000}
        style={[styles.input, styles.noteInput, input]}
      />

      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}

      <Pressable
        onPress={() => void send()}
        disabled={!canSend}
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSend }}
        style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: canSend ? 1 : 0.5 }]}
      >
        <Forward size={16} color={theme.onPrimary} />
        <Text style={[styles.primaryText, { color: theme.onPrimary }]}>
          {sending
            ? 'Sending…'
            : recipients.valid.length > 1
              ? `Forward to ${recipients.valid.length} people`
              : 'Forward invite'}
        </Text>
      </Pressable>
    </SheetModal>
  )
}

/** A meeting found in a conversation's text, with one tap to put it on the calendar. */
export const FoundEventCard: React.FC<{
  threadId: string
  event: MobileImplicitEvent
  theme: EveryBoxThemeTokens
}> = ({ threadId, event, theme }) => {
  const addImplicitEvent = useMobileStore((s) => s.addImplicitEvent)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const startAt = Date.parse(event.startIso)
  const parsedEnd = event.endIso ? Date.parse(event.endIso) : NaN
  const endAt = parsedEnd > startAt ? parsedEnd : startAt + 3_600_000
  const added = Boolean(event.addedEventId)

  const add = async (): Promise<void> => {
    if (busy || added) return
    setBusy(true)
    setError(null)
    const res = await addImplicitEvent(threadId)
    setBusy(false)
    if (res.ok) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    else setError(res.error || 'The event could not be added.')
  }

  return (
    <View style={[styles.foundCard, { backgroundColor: theme.amberSoft, borderColor: hexToRgba(theme.amber, 0.4) }]}>
      <View style={styles.headRow}>
        <Sparkles size={16} color={theme.amber} />
        <View style={styles.headText}>
          <Text style={[styles.kicker, { color: theme.textSecondary }]}>FOUND IN THIS EMAIL</Text>
          <Text style={[styles.foundTitle, { color: theme.textPrimary }]}>{event.title}</Text>
          <Text style={[styles.meta, { color: theme.textSecondary }]}>
            {formatTimeRange(startAt, endAt, false)}
            {event.location ? ` · ${event.location}` : ''}
          </Text>
        </View>
      </View>
      {added ? (
        <View style={styles.metaRow}>
          <Check size={14} color={theme.success} />
          <Text style={[styles.meta, { color: theme.textSecondary }]}>On your calendar</Text>
        </View>
      ) : (
        <Pressable
          onPress={() => void add()}
          disabled={busy}
          accessibilityRole="button"
          style={[styles.wideBtn, { backgroundColor: theme.accentBtn, opacity: busy ? 0.6 : 1 }]}
        >
          <CalendarPlus size={16} color={theme.onPrimary} />
          <Text style={[styles.wideBtnText, { color: theme.onPrimary }]}>{busy ? 'Adding…' : 'Add to calendar'}</Text>
        </Pressable>
      )}
      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  card: { borderRadius: 14, borderWidth: 1, padding: 14, gap: 10, marginBottom: 12 },
  foundCard: { borderRadius: 14, borderWidth: 1, padding: 12, gap: 10, marginTop: 12 },
  headRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  iconWrap: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  headText: { flex: 1, gap: 2 },
  kicker: { fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
  title: { fontSize: 16, fontWeight: '700' },
  foundTitle: { fontSize: 14.5, fontWeight: '700' },
  when: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  metaBlock: { gap: 5 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  meta: { fontSize: 12.5, flexShrink: 1 },
  notice: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, borderRadius: 10, padding: 10 },
  noticeText: { flex: 1, fontSize: 12.5, fontWeight: '600', lineHeight: 17 },
  rsvpRow: { flexDirection: 'row', gap: 8 },
  rsvpBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 4
  },
  rsvpText: { fontSize: 13.5, fontWeight: '700' },
  wideBtn: {
    minHeight: 46,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  wideBtnText: { fontSize: 13.5, fontWeight: '700' },
  secondaryRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  secondaryBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    maxWidth: '100%'
  },
  secondaryText: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  error: { fontSize: 12.5, fontWeight: '600' },
  sheetLead: { fontSize: 13, lineHeight: 19 },
  proposedBox: { borderRadius: 12, borderWidth: 1, padding: 12, gap: 5 },
  proposedLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
  proposedWhen: { fontSize: 14.5, fontWeight: '700', fontVariant: ['tabular-nums'] },
  input: { minHeight: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 12, fontSize: 14 },
  noteInput: { minHeight: 72, paddingTop: 10, textAlignVertical: 'top' },
  primaryBtn: {
    height: 48,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  primaryText: { fontSize: 14.5, fontWeight: '700' }
})
