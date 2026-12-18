import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { Archive, CheckCircle2, Clock, CornerUpLeft, Paperclip, SkipForward, Trash2 } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../src/store/useMobileStore'
import { useAccountScope, useWorkflowStore } from '../src/store/useWorkflowStore'
import { accountInScope, triageQueue } from '../src/data/workflowLogic'
import { ScreenHeader } from '../src/components/ScreenHeader'
import { AccountBadge } from '../src/components/AccountBadge'
import { SnoozeSheet } from '../src/components/WorkflowSheets'

type Outcome = 'archived' | 'trashed' | 'snoozed' | 'kept'

/**
 * Triage: the Inbox one conversation at a time. Each gets one decision (archive, trash, snooze,
 * keep, or open it to reply) and the next one comes up, until the Inbox has been gone through.
 */
export default function TriageScreen(): React.JSX.Element {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const threads = useMobileStore((s) => s.threads)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const archiveThread = useMobileStore((s) => s.archiveThread)
  const trashThread = useMobileStore((s) => s.trashThread)
  const markThreadRead = useMobileStore((s) => s.markThreadRead)
  const snoozed = useWorkflowStore((s) => s.snoozed)
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded)
  const scope = useAccountScope()
  const theme = getThemeTokens(themeId)

  useEffect(() => ensureLoaded(), [ensureLoaded])

  // The list is fixed when the screen opens, so mail arriving meanwhile does not reshuffle it
  const queueIds = useRef<string[] | null>(null)
  if (queueIds.current === null) {
    queueIds.current = triageQueue(threads, snoozed, Date.now(), (id) => accountInScope(id, focusAccountId, scope)).map(
      (t) => t.id
    )
  }
  const total = queueIds.current.length
  const [position, setPosition] = useState(0)
  const [tally, setTally] = useState<Record<Outcome, number>>({ archived: 0, trashed: 0, snoozed: 0, kept: 0 })
  const [snoozeOpen, setSnoozeOpen] = useState(false)

  const currentId = queueIds.current[position]
  const thread = useMemo(() => threads.find((t) => t.id === currentId), [threads, currentId])
  const latest = thread?.messages[thread.messages.length - 1]
  const done = position >= total

  const decide = (outcome: Outcome): void => {
    setTally((t) => ({ ...t, [outcome]: t[outcome] + 1 }))
    setPosition((p) => p + 1)
  }

  // A conversation that was dealt with elsewhere since the list was made is passed over
  useEffect(() => {
    if (!done && (!thread || thread.folderRole !== 'inbox')) setPosition((p) => p + 1)
  }, [done, thread])

  const action = (
    label: string,
    hint: string,
    Icon: typeof Archive,
    color: string,
    onPress: () => void
  ): React.ReactNode => (
    <Pressable
      onPress={() => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        onPress()
      }}
      accessibilityRole="button"
      accessibilityLabel={`${label}. ${hint}`}
      style={({ pressed }) => [
        styles.action,
        { backgroundColor: pressed ? theme.accentSoft : theme.bgElevated, borderColor: theme.borderSubtle }
      ]}
    >
      <Icon size={20} color={color} strokeWidth={2.1} />
      <Text style={[styles.actionLabel, { color: theme.textPrimary }]}>{label}</Text>
    </Pressable>
  )

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ScreenHeader
        theme={theme}
        title="Triage"
        subtitle={total === 0 ? undefined : done ? `${total} gone through` : `${position + 1} of ${total}`}
      />
      {!done && (
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: total, now: position }}
          style={[styles.progressTrack, { backgroundColor: theme.borderSubtle }]}
        >
          <View style={[styles.progressFill, { backgroundColor: theme.accent, width: `${(position / total) * 100}%` }]} />
        </View>
      )}

      {done ? (
        <View style={[styles.finished, { paddingBottom: insets.bottom + 24 }]}>
          <CheckCircle2 size={44} color={theme.success} strokeWidth={1.8} />
          <Text style={[styles.finishedTitle, { color: theme.textPrimary }]}>
            {total === 0 ? 'Nothing to triage' : 'Inbox gone through'}
          </Text>
          <Text style={[styles.finishedText, { color: theme.textSecondary }]}>
            {total === 0
              ? 'There is no mail in the Inbox for the accounts showing.'
              : [
                  tally.archived && `${tally.archived} archived`,
                  tally.trashed && `${tally.trashed} moved to Trash`,
                  tally.snoozed && `${tally.snoozed} snoozed`,
                  tally.kept && `${tally.kept} kept`
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </Text>
          <Pressable
            onPress={() => router.back()}
            accessibilityRole="button"
            style={[styles.doneBtn, { backgroundColor: theme.accentBtn }]}
          >
            <Text style={[styles.doneBtnText, { color: theme.onPrimary }]}>Back to Inbox</Text>
          </Pressable>
        </View>
      ) : thread ? (
        <>
          <ScrollView contentContainerStyle={styles.scroll}>
            <View style={[styles.card, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
              <View style={styles.accountRow}>
                <AccountBadge icon={thread.accountIcon} color={thread.accountColor} size="xs" />
                <Text numberOfLines={1} style={[styles.accountName, { color: theme.textMuted }]}>
                  {thread.accountName}
                </Text>
                {!thread.isRead && (
                  <View style={[styles.unreadPill, { backgroundColor: theme.accentSoft }]}>
                    <Text style={[styles.unreadPillText, { color: theme.accentText }]}>Unread</Text>
                  </View>
                )}
              </View>
              <Text style={[styles.sender, { color: theme.textPrimary }]}>
                {thread.latestFrom.name || thread.latestFrom.email}
              </Text>
              <Text style={[styles.meta, { color: theme.textMuted }]}>
                {thread.latestFrom.email} · {thread.timeLabel}
                {thread.messageCount > 1 ? ` · ${thread.messageCount} messages` : ''}
              </Text>
              <Text style={[styles.subject, { color: theme.textPrimary }]}>{thread.subject || '(no subject)'}</Text>
              {thread.hasAttachments && (
                <View style={styles.attachRow}>
                  <Paperclip size={13} color={theme.textMuted} />
                  <Text style={[styles.meta, { color: theme.textMuted }]}>Has attachments</Text>
                </View>
              )}
              <Text numberOfLines={14} style={[styles.body, { color: theme.textSecondary }]}>
                {(latest?.body || thread.snippet || '').trim().slice(0, 900) || 'No preview for this message.'}
              </Text>
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync()
                  markThreadRead(thread.id, true)
                  router.push({ pathname: '/thread/[id]', params: { id: thread.id } })
                }}
                accessibilityRole="button"
                style={[styles.openBtn, { borderColor: theme.borderStrong }]}
              >
                <CornerUpLeft size={16} color={theme.textPrimary} />
                <Text style={[styles.openBtnText, { color: theme.textPrimary }]}>Open to read or reply</Text>
              </Pressable>
            </View>
          </ScrollView>
          <View style={[styles.actions, { paddingBottom: insets.bottom + TOAST_LANE, borderTopColor: theme.borderSubtle, backgroundColor: theme.bgMain }]}>
            {action('Archive', 'Moves it out of the Inbox', Archive, theme.accentText, () => {
              archiveThread(thread.id)
              decide('archived')
            })}
            {action('Trash', 'Moves it to Trash', Trash2, theme.danger, () => {
              trashThread(thread.id)
              decide('trashed')
            })}
            {action('Snooze', 'Hides it until later', Clock, theme.amber, () => setSnoozeOpen(true))}
            {action('Keep', 'Leaves it in the Inbox', SkipForward, theme.textSecondary, () => decide('kept'))}
          </View>
          <SnoozeSheet
            visible={snoozeOpen}
            theme={theme}
            threadIds={[thread.id]}
            onClose={() => setSnoozeOpen(false)}
            onSnoozed={() => decide('snoozed')}
          />
        </>
      ) : null}
    </View>
  )
}

/** Room kept under the buttons for the undo message, so it never covers them mid-triage. */
const TOAST_LANE = 84

const styles = StyleSheet.create({
  container: { flex: 1 },
  progressTrack: { height: 3 },
  progressFill: { height: 3 },
  scroll: { padding: 16, alignItems: 'center' },
  card: { width: '100%', maxWidth: 720, borderRadius: 16, borderWidth: 1, padding: 18, gap: 6 },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  accountName: { flex: 1, fontSize: 12.5, fontWeight: '600' },
  unreadPill: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3 },
  unreadPillText: { fontSize: 11.5, fontWeight: '700' },
  sender: { fontSize: 18, fontWeight: '700' },
  meta: { fontSize: 12.5 },
  subject: { fontSize: 16, fontWeight: '600', marginTop: 8, lineHeight: 22 },
  attachRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  body: { fontSize: 14.5, lineHeight: 21, marginTop: 6 },
  openBtn: {
    marginTop: 12,
    minHeight: 46,
    borderRadius: 11,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  openBtnText: { fontSize: 14.5, fontWeight: '600' },
  actions: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 12,
    borderTopWidth: 1
  },
  action: {
    flex: 1,
    maxWidth: 172,
    minHeight: 64,
    borderRadius: 13,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5
  },
  actionLabel: { fontSize: 13, fontWeight: '700' },
  finished: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 28 },
  finishedTitle: { fontSize: 20, fontWeight: '700' },
  finishedText: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  doneBtn: { marginTop: 10, minHeight: 48, borderRadius: 12, paddingHorizontal: 24, alignItems: 'center', justifyContent: 'center' },
  doneBtnText: { fontSize: 15, fontWeight: '700' }
})
