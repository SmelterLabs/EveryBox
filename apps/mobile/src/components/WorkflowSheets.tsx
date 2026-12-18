// Panels for the workflow tools: choosing a snooze or reminder time, the list of what is snoozed
// and what is due, and saved workspaces.
import React, { useEffect, useMemo, useState } from 'react'
import { Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { Bell, BellRing, Check, Clock, Layers, Pencil, Plus, Trash2 } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'
import { SheetModal } from './calendar/SheetModal'
import { WhenPicker, rangeFromWhen, whenFromRange, type WhenValue } from './calendar/WhenPicker'
import { AccountBadge } from './AccountBadge'
import { formatScheduleLabel, scheduleTimeError } from '../data/composeLogic'
import {
  WORKSPACE_COLORS,
  reminderPresets,
  snoozePresets,
  workspaceError,
  type MobileWorkspace,
  type TimePreset
} from '../data/workflowLogic'
import { useMobileStore } from '../store/useMobileStore'
import { useWorkflowStore } from '../store/useWorkflowStore'

/** Presets and a day-and-time picker, shared by snooze and reminders. */
const TimeChoice: React.FC<{
  theme: EveryBoxThemeTokens
  presets: TimePreset[]
  now: number
  /** Leads the button that confirms a hand-picked time, such as "Snooze until" */
  verb: string
  onPick: (at: number) => void
}> = ({ theme, presets, now, verb, onPick }) => {
  const [custom, setCustom] = useState<WhenValue | null>(null)
  const firstAt = presets[0]?.at ?? now + 3_600_000
  const shown = custom ?? whenFromRange(firstAt, firstAt + 60_000, false)
  const customAt = rangeFromWhen(shown).startAt
  const customError = scheduleTimeError(customAt, Date.now())
  return (
    <>
      <View style={styles.list}>
        {presets.map((p) => (
          <Pressable
            key={p.key}
            onPress={() => onPick(p.at)}
            accessibilityRole="button"
            accessibilityLabel={`${p.label}, ${formatScheduleLabel(p.at, now)}`}
            style={({ pressed }) => [
              styles.presetRow,
              { backgroundColor: pressed ? theme.accentSoft : theme.bgMain, borderColor: theme.borderSubtle }
            ]}
          >
            <Clock size={16} color={theme.accentText} />
            <Text style={[styles.presetLabel, { color: theme.textPrimary }]}>{p.label}</Text>
            <Text style={[styles.presetWhen, { color: theme.textMuted }]}>{formatScheduleLabel(p.at, now)}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>Or pick a day and time</Text>
      <WhenPicker value={shown} onChange={setCustom} theme={theme} allowAllDay={false} showLength={false} startLabel="Time" />
      {customError && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {customError}
        </Text>
      )}
      <Pressable
        onPress={() => !customError && onPick(customAt)}
        disabled={Boolean(customError)}
        accessibilityRole="button"
        style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: customError ? 0.5 : 1 }]}
      >
        <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>
          {verb} {formatScheduleLabel(customAt, now)}
        </Text>
      </Pressable>
    </>
  )
}

export const SnoozeSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  threadIds: string[]
  onClose: () => void
  /** Called after a time was chosen, so the screen can move on from the snoozed conversation */
  onSnoozed?: () => void
}> = ({ visible, theme, threadIds, onClose, onSnoozed }) => {
  const snoozed = useWorkflowStore((s) => s.snoozed)
  const snoozeThreads = useWorkflowStore((s) => s.snoozeThreads)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (visible) setNow(Date.now())
  }, [visible])
  const presets = useMemo(() => snoozePresets(now), [now])
  const alreadySnoozed = threadIds.some((id) => (snoozed[id] ?? 0) > now)

  const pick = (at: number | null): void => {
    void Haptics.selectionAsync()
    snoozeThreads(threadIds, at)
    onClose()
    if (at !== null) onSnoozed?.()
  }

  return (
    <SheetModal visible={visible} title="Snooze" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        {threadIds.length > 1 ? `These ${threadIds.length} conversations leave` : 'The conversation leaves'} the Inbox
        and comes back at the time you pick.
      </Text>
      <TimeChoice theme={theme} presets={presets} now={now} verb="Snooze until" onPick={pick} />
      {alreadySnoozed && (
        <Pressable onPress={() => pick(null)} accessibilityRole="button" style={styles.textBtn}>
          <Text style={[styles.textBtnText, { color: theme.accentText }]}>Bring back to the Inbox now</Text>
        </Pressable>
      )}
    </SheetModal>
  )
}

const COLOR_NAMES: Record<string, string> = {
  '#3b82f6': 'blue',
  '#10b981': 'green',
  '#f59e0b': 'amber',
  '#ef4444': 'red',
  '#8b5cf6': 'purple',
  '#ec4899': 'pink',
  '#14b8a6': 'teal'
}

export interface ReminderTarget {
  threadId: string
  accountId: string
  subject: string
  sender: string
}

export const ReminderSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  target: ReminderTarget | null
  onClose: () => void
}> = ({ visible, theme, target, onClose }) => {
  const addReminder = useWorkflowStore((s) => s.addReminder)
  const sharedWithDesktop = useWorkflowStore((s) => s.sharedWithDesktop)
  const accounts = useMobileStore((s) => s.accounts)
  const showToast = useMobileStore((s) => s.showToast)
  const [now, setNow] = useState(() => Date.now())
  const [onlyIfNoReply, setOnlyIfNoReply] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!visible) return
    setNow(Date.now())
    setOnlyIfNoReply(false)
    setError(null)
  }, [visible])
  const presets = useMemo(() => reminderPresets(now), [now])
  // The desktop is the one that can tell whether a reply came in, so the choice is offered only there
  const keptByDesktop =
    sharedWithDesktop && accounts.some((a) => a.id === target?.accountId && a.provider === 'companion')

  const pick = async (at: number): Promise<void> => {
    if (!target || busy) return
    setBusy(true)
    const problem = await addReminder({
      threadId: target.threadId,
      accountId: target.accountId,
      subject: target.subject,
      sender: target.sender,
      title: `Follow up: ${target.subject || '(no subject)'}`,
      dueAt: at,
      onlyIfNoReply: keptByDesktop && onlyIfNoReply
    })
    setBusy(false)
    if (problem) {
      setError(problem)
      return
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    showToast(`Reminder set for ${formatScheduleLabel(at, Date.now())}`)
    onClose()
  }

  return (
    <SheetModal visible={visible} title="Remind me to follow up" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        The conversation stays where it is. A reminder shows above your Inbox when the time comes.
      </Text>
      {keptByDesktop && (
        <View style={[styles.switchRow, { borderColor: theme.borderSubtle, backgroundColor: theme.bgMain }]}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.presetLabel, { color: theme.textPrimary }]}>Only if nobody replies</Text>
            <Text style={[styles.small, { color: theme.textMuted }]}>The reminder is dropped when an answer arrives first.</Text>
          </View>
          <Switch
            value={onlyIfNoReply}
            onValueChange={setOnlyIfNoReply}
            accessibilityLabel="Only remind me if nobody replies"
            trackColor={{ true: theme.accent, false: theme.borderStrong }}
          />
        </View>
      )}
      <TimeChoice theme={theme} presets={presets} now={now} verb="Remind me" onPick={(at) => void pick(at)} />
      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
    </SheetModal>
  )
}

/** Everything waiting on a time: reminders (due ones first) and snoozed conversations. */
export const SnoozedAndRemindersSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
  onOpenThread: (threadId: string) => void
}> = ({ visible, theme, onClose, onOpenThread }) => {
  const snoozed = useWorkflowStore((s) => s.snoozed)
  const reminders = useWorkflowStore((s) => s.reminders)
  const snoozeThreads = useWorkflowStore((s) => s.snoozeThreads)
  const completeReminder = useWorkflowStore((s) => s.completeReminder)
  const moveReminder = useWorkflowStore((s) => s.moveReminder)
  const threads = useMobileStore((s) => s.threads)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (visible) setNow(Date.now())
  }, [visible, snoozed, reminders])

  const snoozedRows = useMemo(
    () =>
      Object.entries(snoozed)
        .filter(([, until]) => until > now)
        .sort((a, b) => a[1] - b[1])
        .map(([id, until]) => ({ id, until, thread: threads.find((t) => t.id === id) })),
    [snoozed, threads, now]
  )
  const open = (threadId: string): void => {
    onClose()
    onOpenThread(threadId)
  }

  return (
    <SheetModal visible={visible} title="Snoozed and reminders" theme={theme} onClose={onClose}>
      <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>Follow-up reminders</Text>
      {reminders.length === 0 && (
        <Text style={[styles.lead, { color: theme.textMuted }]}>
          No reminders. Open a conversation and tap the bell to be reminded to follow up.
        </Text>
      )}
      <View style={styles.list}>
        {reminders.map((r) => {
          const due = r.dueAt <= now
          const known = r.threadId ? threads.some((t) => t.id === r.threadId) : false
          return (
            <View key={r.id} style={[styles.card, { backgroundColor: theme.bgMain, borderColor: due ? theme.amber : theme.borderSubtle }]}>
              <Pressable
                onPress={() => known && r.threadId && open(r.threadId)}
                disabled={!known}
                accessibilityRole={known ? 'button' : undefined}
                accessibilityLabel={`${r.title}, ${due ? 'due' : 'due ' + formatScheduleLabel(r.dueAt, now)}${known ? ', open conversation' : ''}`}
              >
                <View style={styles.cardHead}>
                  {due ? <BellRing size={15} color={theme.amber} /> : <Bell size={15} color={theme.textSecondary} />}
                  <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.textPrimary }]}>
                    {r.title}
                  </Text>
                </View>
                <Text style={[styles.small, { color: due ? theme.amber : theme.textMuted }]}>
                  {due ? 'Due now' : formatScheduleLabel(r.dueAt, now)}
                  {r.sender ? ` · ${r.sender}` : ''}
                  {r.onlyIfNoReply ? ' · only if nobody replies' : ''}
                </Text>
              </Pressable>
              <View style={styles.cardActions}>
                <Pressable
                  onPress={() => {
                    void Haptics.selectionAsync()
                    void completeReminder(r.id)
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Mark reminder done: ${r.title}`}
                  style={[styles.smallBtn, { borderColor: theme.borderStrong }]}
                >
                  <Check size={14} color={theme.textPrimary} />
                  <Text style={[styles.smallBtnText, { color: theme.textPrimary }]}>Done</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    void Haptics.selectionAsync()
                    void moveReminder(r.id, reminderPresets(Date.now())[0].at)
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Remind me tomorrow instead: ${r.title}`}
                  style={[styles.smallBtn, { borderColor: theme.borderStrong }]}
                >
                  <Clock size={14} color={theme.textPrimary} />
                  <Text style={[styles.smallBtnText, { color: theme.textPrimary }]}>Tomorrow</Text>
                </Pressable>
              </View>
            </View>
          )
        })}
      </View>

      <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>Snoozed conversations</Text>
      {snoozedRows.length === 0 && (
        <Text style={[styles.lead, { color: theme.textMuted }]}>
          Nothing is snoozed. Snooze a conversation to hide it until you can deal with it.
        </Text>
      )}
      <View style={styles.list}>
        {snoozedRows.map((row) => (
          <View key={row.id} style={[styles.card, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
            <Pressable
              onPress={() => row.thread && open(row.id)}
              disabled={!row.thread}
              accessibilityRole={row.thread ? 'button' : undefined}
              accessibilityLabel={`${row.thread?.subject || 'Conversation'}, back ${formatScheduleLabel(row.until, now)}`}
            >
              <View style={styles.cardHead}>
                <Clock size={15} color={theme.accentText} />
                <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.textPrimary }]}>
                  {row.thread?.subject || 'A conversation not on this device yet'}
                </Text>
              </View>
              <Text style={[styles.small, { color: theme.textMuted }]}>
                Back {formatScheduleLabel(row.until, now)}
                {row.thread ? ` · ${row.thread.latestFrom.name || row.thread.latestFrom.email}` : ''}
              </Text>
            </Pressable>
            <View style={styles.cardActions}>
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync()
                  snoozeThreads([row.id], null)
                }}
                accessibilityRole="button"
                accessibilityLabel={`Bring back now: ${row.thread?.subject || 'conversation'}`}
                style={[styles.smallBtn, { borderColor: theme.borderStrong }]}
              >
                <Text style={[styles.smallBtnText, { color: theme.textPrimary }]}>Bring back now</Text>
              </Pressable>
            </View>
          </View>
        ))}
      </View>
    </SheetModal>
  )
}

/** Choose, make, change and delete saved workspaces. */
export const WorkspaceSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
  /** Opens straight on the form for a new workspace */
  startNew?: boolean
}> = ({ visible, theme, onClose, startNew }) => {
  const workspaces = useWorkflowStore((s) => s.workspaces)
  const activeId = useWorkflowStore((s) => s.activeWorkspaceId)
  const setActiveWorkspace = useWorkflowStore((s) => s.setActiveWorkspace)
  const saveWorkspace = useWorkflowStore((s) => s.saveWorkspace)
  const deleteWorkspace = useWorkflowStore((s) => s.deleteWorkspace)
  const allAccounts = useMobileStore((s) => s.accounts)
  const accounts = useMemo(() => allAccounts.filter((a) => a.isEnabled), [allAccounts])

  const [editing, setEditing] = useState<{ id?: string; name: string; accountIds: string[]; color: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const blank = (): { name: string; accountIds: string[]; color: string } => ({
    name: '',
    accountIds: [],
    color: WORKSPACE_COLORS[workspaces.length % WORKSPACE_COLORS.length]
  })
  useEffect(() => {
    if (!visible) return
    setEditing(startNew ? blank() : null)
    setError(null)
    // Only when the panel opens; the list changing underneath must not reset a half-filled form
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, startNew])

  const choose = (id: string | null): void => {
    void Haptics.selectionAsync()
    setActiveWorkspace(id)
    onClose()
  }

  const save = async (): Promise<void> => {
    if (!editing || busy) return
    const problem = workspaceError(editing, workspaces)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    const failed = await saveWorkspace(editing)
    setBusy(false)
    if (failed) {
      setError(failed)
      return
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    setEditing(null)
    setError(null)
  }

  const confirmDelete = (w: MobileWorkspace): void => {
    Alert.alert(
      `Delete "${w.name}"?`,
      w.origin === 'desktop'
        ? 'The workspace is removed here and on your computer. Your accounts and mail are not touched.'
        : 'Your accounts and mail are not touched.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete workspace',
          style: 'destructive',
          onPress: () => {
            void deleteWorkspace(w.id).then((failed) => {
              if (failed) setError(failed)
              else setEditing(null)
            })
          }
        }
      ]
    )
  }

  if (editing) {
    const existing = editing.id ? workspaces.find((w) => w.id === editing.id) : undefined
    return (
      <SheetModal visible={visible} title={existing ? 'Edit workspace' : 'New workspace'} theme={theme} onClose={onClose}>
        <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>Name</Text>
        <TextInput
          value={editing.name}
          onChangeText={(name) => {
            setEditing({ ...editing, name })
            setError(null)
          }}
          placeholder="For example: Client work"
          placeholderTextColor={theme.textMuted}
          accessibilityLabel="Workspace name"
          maxLength={60}
          style={[styles.input, { color: theme.textPrimary, borderColor: theme.borderStrong, backgroundColor: theme.bgMain }]}
        />
        <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>Accounts it shows</Text>
        <View style={styles.list}>
          {accounts.map((acc) => {
            const on = editing.accountIds.includes(acc.id)
            return (
              <Pressable
                key={acc.id}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setError(null)
                  setEditing({
                    ...editing,
                    accountIds: on ? editing.accountIds.filter((id) => id !== acc.id) : [...editing.accountIds, acc.id]
                  })
                }}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`${acc.name}, ${acc.email}`}
                style={[
                  styles.presetRow,
                  { backgroundColor: on ? theme.accentSoft : theme.bgMain, borderColor: on ? theme.accent : theme.borderSubtle }
                ]}
              >
                <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={[styles.presetLabel, { color: theme.textPrimary }]}>
                    {acc.name}
                  </Text>
                  <Text numberOfLines={1} style={[styles.small, { color: theme.textMuted }]}>
                    {acc.email}
                  </Text>
                </View>
                {on && <Check size={17} color={theme.accentText} strokeWidth={2.4} />}
              </Pressable>
            )
          })}
        </View>
        <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>Color</Text>
        <View style={styles.colorRow}>
          {WORKSPACE_COLORS.map((color) => (
            <Pressable
              key={color}
              onPress={() => setEditing({ ...editing, color })}
              accessibilityRole="radio"
              accessibilityState={{ selected: editing.color === color }}
              accessibilityLabel={`Color ${COLOR_NAMES[color] ?? color}`}
              style={[
                styles.colorDot,
                { backgroundColor: color, borderColor: editing.color === color ? theme.textPrimary : 'transparent' }
              ]}
            />
          ))}
        </View>
        {error && (
          <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
            {error}
          </Text>
        )}
        <Pressable
          onPress={() => void save()}
          disabled={busy}
          accessibilityRole="button"
          style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: busy ? 0.6 : 1 }]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>{busy ? 'Saving…' : 'Save workspace'}</Text>
        </Pressable>
        <View style={styles.footerRow}>
          <Pressable onPress={() => setEditing(null)} accessibilityRole="button" style={styles.textBtn}>
            <Text style={[styles.textBtnText, { color: theme.textSecondary }]}>All workspaces</Text>
          </Pressable>
          {existing && (
            <Pressable onPress={() => confirmDelete(existing)} accessibilityRole="button" style={styles.textBtn}>
              <Trash2 size={15} color={theme.danger} />
              <Text style={[styles.textBtnText, { color: theme.danger }]}>Delete</Text>
            </Pressable>
          )}
        </View>
      </SheetModal>
    )
  }

  return (
    <SheetModal visible={visible} title="Workspaces" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        A workspace shows the mail and calendars of a chosen set of accounts, and hides the rest until you switch back.
      </Text>
      <View style={styles.list}>
        <Pressable
          onPress={() => choose(null)}
          accessibilityRole="radio"
          accessibilityState={{ selected: activeId === null }}
          style={[
            styles.presetRow,
            { backgroundColor: activeId === null ? theme.accentSoft : theme.bgMain, borderColor: activeId === null ? theme.accent : theme.borderSubtle }
          ]}
        >
          <Layers size={16} color={theme.accentText} />
          <Text style={[styles.presetLabel, { color: theme.textPrimary }]}>All accounts</Text>
          {activeId === null && <Check size={17} color={theme.accentText} strokeWidth={2.4} />}
        </Pressable>
        {workspaces.map((w) => {
          const active = w.id === activeId
          const names =
            w.accountIds.length === 0
              ? 'Every account'
              : accounts.filter((a) => w.accountIds.includes(a.id)).map((a) => a.name).join(', ') || 'No account switched on'
          return (
            <View
              key={w.id}
              style={[
                styles.presetRow,
                styles.workspaceRow,
                { backgroundColor: active ? theme.accentSoft : theme.bgMain, borderColor: active ? theme.accent : theme.borderSubtle }
              ]}
            >
              <Pressable
                onPress={() => choose(w.id)}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`${w.name}, ${names}`}
                style={styles.workspaceMain}
              >
                <View style={[styles.swatch, { backgroundColor: w.color }]} />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={[styles.presetLabel, { color: theme.textPrimary }]}>
                    {w.name}
                  </Text>
                  <Text numberOfLines={1} style={[styles.small, { color: theme.textMuted }]}>
                    {names}
                    {w.origin === 'desktop' ? ' · shared with your computer' : ''}
                  </Text>
                </View>
                {active && <Check size={17} color={theme.accentText} strokeWidth={2.4} />}
              </Pressable>
              <Pressable
                onPress={() => {
                  setError(null)
                  setEditing({ id: w.id, name: w.name, accountIds: w.accountIds, color: w.color })
                }}
                accessibilityRole="button"
                accessibilityLabel={`Edit ${w.name}`}
                hitSlop={8}
                style={styles.editBtn}
              >
                <Pencil size={16} color={theme.textSecondary} />
              </Pressable>
            </View>
          )
        })}
      </View>
      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
      <Pressable
        onPress={() => {
          setError(null)
          setEditing(blank())
        }}
        accessibilityRole="button"
        style={[styles.outlineBtn, { borderColor: theme.borderStrong }]}
      >
        <Plus size={16} color={theme.textPrimary} />
        <Text style={[styles.primaryBtnText, { color: theme.textPrimary }]}>New workspace</Text>
      </Pressable>
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  lead: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16, marginTop: 1 },
  list: { gap: 8 },
  presetRow: {
    minHeight: 48,
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  presetLabel: { flex: 1, fontSize: 14.5, fontWeight: '600' },
  presetWhen: { fontSize: 12.5 },
  sectionLabel: { fontSize: 12, fontWeight: '700', marginTop: 4 },
  fieldLabel: { fontSize: 12, fontWeight: '700', marginTop: 2 },
  error: { fontSize: 12.5, fontWeight: '600' },
  primaryBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  outlineBtn: {
    minHeight: 48,
    borderRadius: 11,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  textBtn: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 },
  textBtnText: { fontSize: 14, fontWeight: '600' },
  footerRow: { flexDirection: 'row', justifyContent: 'space-between' },
  switchRow: {
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  card: { borderRadius: 11, borderWidth: 1, padding: 12, gap: 8 },
  cardHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  cardTitle: { flex: 1, fontSize: 14, fontWeight: '600', lineHeight: 19 },
  cardActions: { flexDirection: 'row', gap: 8 },
  smallBtn: {
    minHeight: 40,
    borderRadius: 9,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  smallBtnText: { fontSize: 13, fontWeight: '600' },
  input: { minHeight: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 12, fontSize: 15 },
  colorRow: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  colorDot: { width: 34, height: 34, borderRadius: 17, borderWidth: 3 },
  workspaceRow: { paddingRight: 4 },
  workspaceMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40 },
  swatch: { width: 14, height: 14, borderRadius: 4 },
  editBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }
})
