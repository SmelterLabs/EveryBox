import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { ArrowUp, CalendarPlus, Check, MonitorSmartphone, RotateCcw, Sparkles, Zap } from 'lucide-react-native'
import { getThemeTokens, type AssistantProposedAction, type AssistantResponse } from '@everybox/shared'
import { useMobileStore } from '../src/store/useMobileStore'
import { desktopLink, useAccountScope } from '../src/store/useWorkflowStore'
import {
  accountInScope,
  assistantActionKind,
  assistantBulkAction,
  assistantHistory,
  cleanRuleDraft,
  describeAssistantAction,
  phoneThreadId,
  type AssistantTurn
} from '../src/data/workflowLogic'
import { askCompanionAssistant, companionAutopilotRules, companionDesktopAccountId } from '../src/sync/companionClient'
import { formatScheduleLabel } from '../src/data/composeLogic'
import { offerCompose } from '../src/data/composeHandoff'
import { ScreenHeader } from '../src/components/ScreenHeader'

const STARTERS = ['What needs a reply today?', 'Summarize my unread mail', 'When am I free tomorrow afternoon?']

const BADGE_TONE: Record<string, 'danger' | 'accent' | 'muted'> = {
  Urgent: 'danger',
  Deadline: 'danger',
  Reply: 'accent',
  Read: 'muted',
  Update: 'muted'
}

/**
 * Inbox Assistant: a conversation about your mail and calendar. The questions go to EveryBox on
 * your computer, which answers with the private AI set up there; nothing is sent anywhere else.
 */
export default function AssistantScreen(): React.JSX.Element {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const threads = useMobileStore((s) => s.threads)
  const accounts = useMobileStore((s) => s.accounts)
  const folders = useMobileStore((s) => s.folders)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const bulkThreadAction = useMobileStore((s) => s.bulkThreadAction)
  const moveThreadsToFolder = useMobileStore((s) => s.moveThreadsToFolder)
  const createCalendarEvent = useMobileStore((s) => s.createCalendarEvent)
  const showToast = useMobileStore((s) => s.showToast)
  const scope = useAccountScope()
  const theme = getThemeTokens(themeId)

  const [turns, setTurns] = useState<AssistantTurn[]>([])
  const [input, setInput] = useState('')
  const [doneActions, setDoneActions] = useState<Set<string>>(new Set())
  const scroller = useRef<ScrollView>(null)
  const busy = turns.some((t) => t.answer === null && !t.error)

  const paired = useMemo(
    () => !isDemoMode && accounts.some((a) => a.isEnabled && a.provider === 'companion'),
    [accounts, isDemoMode]
  )
  const available = isDemoMode || paired

  useEffect(() => {
    const t = setTimeout(() => scroller.current?.scrollToEnd({ animated: true }), 80)
    return () => clearTimeout(t)
  }, [turns])

  /** This device's id for a conversation the desktop named. */
  const localThreadId = (desktopAccountId: string, desktopThreadId: string): string => {
    if (isDemoMode) return desktopThreadId
    const phoneAccountId = desktopLink()?.phoneIdByDesktopId.get(desktopAccountId)
    return phoneAccountId ? phoneThreadId(phoneAccountId, desktopThreadId) : desktopThreadId
  }
  /** The same, when only the conversation id is known: the desktop's ids start with its account id. */
  const localThreadIdFromDesktopId = (desktopThreadId: string): string | null => {
    if (isDemoMode) return desktopThreadId
    const link = desktopLink()
    if (!link) return null
    for (const [desktopAccountId, phoneAccountId] of link.phoneIdByDesktopId) {
      if (desktopThreadId.startsWith(`${desktopAccountId}|`)) return phoneThreadId(phoneAccountId, desktopThreadId)
    }
    return null
  }

  const demoAnswer = (question: string): AssistantResponse => {
    const inbox = threads.filter((t) => t.folderRole === 'inbox' && accountInScope(t.accountId, focusAccountId, scope))
    const needs = inbox.filter((t) => !t.isRead && t.category === 'people').slice(0, 3)
    const updates = inbox.filter((t) => t.category === 'updates')
    const first = needs[0]
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(14, 0, 0, 0)
    const actions: AssistantProposedAction[] = []
    if (first) {
      actions.push({
        id: 'demo-reply',
        type: 'draft_reply',
        label: `Draft a reply to ${first.latestFrom.name}`,
        description: 'Opens a reply with a first draft for you to edit.',
        threadId: first.id,
        accountId: first.accountId,
        to: first.latestFrom.email,
        subject: `Re: ${first.subject}`,
        instruction: 'Acknowledge and confirm next steps.',
        draftBody: `Hi ${first.latestFrom.name.split(' ')[0]},\n\nThanks for this. I will go through it today and come back to you with anything I need.\n\nBest,\nAlex`,
        preview: [{ threadId: first.id, from: first.latestFrom.email, subject: first.subject }]
      })
    }
    actions.push({
      id: 'demo-event',
      type: 'create_calendar_event',
      label: 'Block time to clear the Inbox',
      description: `Adds 30 minutes ${formatScheduleLabel(tomorrow.getTime(), Date.now())}.`,
      event: { title: 'Inbox catch-up', startAt: tomorrow.getTime(), endAt: tomorrow.getTime() + 30 * 60_000, allDay: false }
    })
    if (updates.length > 0) {
      actions.push({
        id: 'demo-archive',
        type: 'archive_threads',
        label: `Archive ${updates.length} update${updates.length === 1 ? '' : 's'}`,
        description: 'Moves newsletters and receipts out of the Inbox.',
        threadIds: updates.map((t) => t.id),
        preview: updates.map((t) => ({ threadId: t.id, from: t.latestFrom.email, subject: t.subject }))
      })
    }
    return {
      ok: true,
      summary:
        needs.length > 0
          ? `This is sample mail, so this is a sample answer to "${question}". ${needs.length} conversation${needs.length === 1 ? ' is' : 's are'} waiting on you; the most pressing is from ${first.latestFrom.name}.`
          : `This is sample mail, so this is a sample answer to "${question}". Nothing in the Inbox is waiting on you.`,
      counts: { needsYou: needs.length, worthALook: 0, updates: updates.length },
      dateRange: 'Today',
      cards: needs.map((t, i) => ({
        threadId: t.id,
        accountId: t.accountId,
        senderName: t.latestFrom.name,
        senderEmail: t.latestFrom.email,
        subject: t.subject,
        date: t.lastMessageAt,
        bucket: 'needs_you',
        badge: i === 0 ? 'Reply' : 'Read',
        reason: t.snippet
      })),
      actions,
      followUps: ['Which of these is most urgent?', 'What did I miss yesterday?'],
      providerLabel: 'Sample answer'
    }
  }

  const ask = async (raw: string): Promise<void> => {
    const question = raw.trim()
    if (!question || busy || !available) return
    void Haptics.selectionAsync()
    const id = `turn-${Date.now()}`
    const earlier = turns
    setTurns([...earlier, { id, question, answer: null }])
    setInput('')
    const finish = (patch: Partial<AssistantTurn>): void =>
      setTurns((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)))

    if (isDemoMode) {
      setTimeout(() => finish({ answer: demoAnswer(question) }), 700)
      return
    }
    const link = desktopLink()
    if (!link) {
      finish({ error: 'This device is no longer paired with EveryBox on your computer.' })
      return
    }
    try {
      const answer = await askCompanionAssistant(link.channel, {
        question,
        history: assistantHistory(earlier),
        desktopAccountIds: link.accounts
          .filter((a) => accountInScope(a.id, focusAccountId, scope))
          .map((a) => companionDesktopAccountId(a))
      })
      finish({ answer })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      finish({
        error: /abort|network|fetch|timed out/i.test(message)
          ? 'EveryBox on your computer did not answer. Check that it is open and that this device can reach it, then try again.'
          : message
      })
    }
  }

  const markDone = (actionId: string): void => setDoneActions((prev) => new Set(prev).add(actionId))

  /** The conversations on this device an action would change; shown on its card and used when it is tapped. */
  const affectedThreads = (action: AssistantProposedAction): typeof threads => {
    if (!('threadIds' in action)) return []
    const found = action.threadIds.flatMap((desktopId) => {
      const id = localThreadIdFromDesktopId(desktopId)
      return threads.filter((t) => t.id === id)
    })
    // A folder belongs to one account, so a move takes the conversations of the first one's account
    return action.type === 'move_threads' ? found.filter((t) => t.accountId === found[0].accountId) : found
  }

  const runAction = async (turnId: string, action: AssistantProposedAction): Promise<void> => {
    const key = `${turnId}:${action.id}`
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    const affected = affectedThreads(action)
    const ids = affected.map((t) => t.id)
    const { button, facts } = describeAssistantAction(action, affected.map((t) => ({ from: t.latestFrom, subject: t.subject })))

    switch (assistantActionKind(action)) {
      case 'threads': {
        if (!('threadIds' in action)) return
        const bulk = assistantBulkAction(action.type)
        if (!bulk || ids.length === 0) {
          showToast('Those conversations are not on this device yet. Sync, then try again.')
          return
        }
        const go = (): void => {
          bulkThreadAction(ids, bulk)
          markDone(key)
        }
        if (bulk === 'trash') {
          Alert.alert(`${button}?`, facts.join('\n'), [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Move to Trash', style: 'destructive', onPress: go }
          ])
        } else go()
        return
      }
      case 'move': {
        if (action.type !== 'move_threads') return
        const accountId = affected[0]?.accountId
        const wanted = action.folderName.toLowerCase()
        const folder = folders.find(
          (f) => f.accountId === accountId && (f.name.toLowerCase() === wanted || f.name.toLowerCase().endsWith(`/${wanted}`))
        )
        if (ids.length === 0 || !accountId || !folder) {
          showToast(`The folder "${action.folderName}" is not on this device. Make it first, or do this on your computer.`)
          return
        }
        moveThreadsToFolder(ids, { accountId, role: 'custom', folderName: folder.name })
        markDone(key)
        return
      }
      case 'event': {
        if (action.type !== 'create_calendar_event') return
        const ev = action.event
        const phoneAccountId = ev.accountId && !isDemoMode ? desktopLink()?.phoneIdByDesktopId.get(ev.accountId) : undefined
        try {
          await createCalendarEvent({
            accountId: phoneAccountId,
            title: ev.title,
            startAt: ev.startAt,
            endAt: ev.endAt,
            allDay: ev.allDay,
            location: ev.location,
            description: ev.description
          })
          markDone(key)
        } catch (err) {
          // Left undone so it can be tried again
          showToast(`Could not add "${ev.title}": ${err instanceof Error ? err.message : String(err)}`, undefined, 3800)
        }
        return
      }
      case 'reply': {
        if (action.type !== 'draft_reply') return
        const threadId = localThreadId(action.accountId, action.threadId)
        const known = threads.some((t) => t.id === threadId)
        if (known) offerCompose({ body: action.draftBody })
        router.push({
          pathname: '/compose',
          params: known
            ? { threadId, mode: 'reply' }
            : { to: action.to, subject: action.subject, body: action.draftBody ?? '' }
        })
        markDone(key)
        return
      }
      case 'rule': {
        if (action.type !== 'create_rule') return
        if (isDemoMode) {
          showToast('Rules are saved once this device is paired with EveryBox on your computer.')
          return
        }
        const link = desktopLink()
        if (!link) return
        const save = async (): Promise<void> => {
          try {
            await companionAutopilotRules(link.channel, { save: { ...cleanRuleDraft(action.rule), enabled: true } })
            showToast('Rule saved and switched on')
            markDone(key)
          } catch (err) {
            showToast(`The rule could not be saved: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        // A rule goes on acting on future mail, so it takes a second look
        Alert.alert('Switch on this rule?', `${facts.join('\n')}\n\nIt acts on new mail by itself until you switch it off.`, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Save and switch on', onPress: () => void save() }
        ])
        return
      }
      default:
        return
    }
  }

  const bookSlot = (turnId: string, actionId: string, slot: { startAt: number; endAt: number; label: string }): void => {
    Alert.alert('Hold this time?', `Adds "Hold" to your calendar: ${slot.label}.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Add to calendar',
        onPress: () => {
          createCalendarEvent({ title: 'Hold', startAt: slot.startAt, endAt: slot.endAt, allDay: false }).then(
            () => markDone(`${turnId}:${actionId}:${slot.startAt}`),
            (err: unknown) =>
              showToast(`Could not hold that time: ${err instanceof Error ? err.message : String(err)}`, undefined, 3800)
          )
        }
      }
    ])
  }

  const openCard = (desktopAccountId: string, desktopThreadId: string): void => {
    const id = localThreadId(desktopAccountId, desktopThreadId)
    if (!threads.some((t) => t.id === id)) {
      showToast('That conversation is not on this device yet. Sync, then try again.')
      return
    }
    void Haptics.selectionAsync()
    router.push({ pathname: '/thread/[id]', params: { id } })
  }

  const renderAnswer = (turn: AssistantTurn): React.ReactNode => {
    if (turn.error) {
      return (
        <View style={[styles.bubble, { backgroundColor: theme.dangerSoft, borderColor: theme.danger }]}>
          <Text accessibilityRole="alert" style={[styles.answerText, { color: theme.textPrimary }]}>
            {turn.error}
          </Text>
          <Pressable
            onPress={() => {
              setTurns((list) => list.filter((t) => t.id !== turn.id))
              void ask(turn.question)
            }}
            accessibilityRole="button"
            style={[styles.chip, { borderColor: theme.borderStrong }]}
          >
            <RotateCcw size={14} color={theme.textPrimary} />
            <Text style={[styles.chipText, { color: theme.textPrimary }]}>Try again</Text>
          </Pressable>
        </View>
      )
    }
    const a = turn.answer
    if (!a) {
      return (
        <View style={[styles.bubble, styles.thinking, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
          <ActivityIndicator size="small" color={theme.accent} />
          <Text style={[styles.meta, { color: theme.textSecondary }]}>
            {isDemoMode ? 'Thinking…' : 'Asking EveryBox on your computer…'}
          </Text>
        </View>
      )
    }
    if (!a.ok) {
      return (
        <View style={[styles.bubble, { backgroundColor: theme.amberSoft, borderColor: theme.amber }]}>
          <Text style={[styles.answerText, { color: theme.textPrimary }]}>
            {a.unconfigured
              ? 'Private AI is not set up in EveryBox on your computer yet. Open its Settings, choose an AI provider, then ask again.'
              : a.error || a.summary || 'The assistant could not answer that.'}
          </Text>
        </View>
      )
    }
    return (
      <View style={[styles.bubble, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
        <Text selectable style={[styles.answerText, { color: theme.textPrimary }]}>
          {a.summary}
        </Text>
        {a.cards.map((card) => {
          const tone = BADGE_TONE[card.badge] ?? 'muted'
          const color = tone === 'danger' ? theme.danger : tone === 'accent' ? theme.accentText : theme.textSecondary
          return (
            <Pressable
              key={card.threadId}
              onPress={() => openCard(card.accountId, card.threadId)}
              accessibilityRole="button"
              accessibilityLabel={`${card.badge}: ${card.subject}, from ${card.senderName}. Open conversation`}
              style={({ pressed }) => [
                styles.card,
                { backgroundColor: pressed ? theme.accentSoft : theme.bgMain, borderColor: theme.borderSubtle }
              ]}
            >
              <View style={styles.cardHead}>
                <Text numberOfLines={1} style={[styles.cardSender, { color: theme.textPrimary }]}>
                  {card.senderName || card.senderEmail}
                </Text>
                <Text style={[styles.badge, { color }]}>{card.badge}</Text>
              </View>
              <Text numberOfLines={1} style={[styles.cardSubject, { color: theme.textPrimary }]}>
                {card.subject || '(no subject)'}
              </Text>
              {card.reason ? (
                <Text numberOfLines={2} style={[styles.meta, { color: theme.textSecondary }]}>
                  {card.reason}
                </Text>
              ) : null}
            </Pressable>
          )
        })}
        {(a.actions ?? []).map((action) => {
          const key = `${turn.id}:${action.id}`
          const done = doneActions.has(key)
          if (action.type === 'find_free_slots') {
            return (
              <View key={action.id} style={styles.actionBlock}>
                <Text style={[styles.actionTitle, { color: theme.textPrimary }]}>{describeAssistantAction(action, []).button}</Text>
                {action.slots.length === 0 && (
                  <Text style={[styles.meta, { color: theme.textSecondary }]}>No free time was found in that range.</Text>
                )}
                <View style={styles.chipRow}>
                  {action.slots.slice(0, 8).map((slot) => {
                    const held = doneActions.has(`${key}:${slot.startAt}`)
                    return (
                      <Pressable
                        key={slot.startAt}
                        onPress={() => bookSlot(turn.id, action.id, slot)}
                        disabled={held}
                        accessibilityRole="button"
                        accessibilityLabel={held ? `${slot.label}, added to calendar` : `Hold ${slot.label}`}
                        style={[styles.chip, { borderColor: held ? theme.success : theme.borderStrong }]}
                      >
                        {held ? <Check size={14} color={theme.success} /> : <CalendarPlus size={14} color={theme.accentText} />}
                        <Text style={[styles.chipText, { color: theme.textPrimary }]}>{slot.label}</Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>
            )
          }
          const { button, facts } = describeAssistantAction(
            action,
            affectedThreads(action).map((t) => ({ from: t.latestFrom, subject: t.subject }))
          )
          return (
            <View key={action.id} style={styles.actionBlock}>
              {facts.map((fact, i) => (
                <Text key={i} style={[styles.meta, { color: theme.textSecondary }]}>
                  {fact}
                </Text>
              ))}
              <Pressable
                onPress={() => void runAction(turn.id, action)}
                disabled={done}
                accessibilityRole="button"
                accessibilityLabel={done ? `${button}, done` : button}
                style={[
                  styles.actionBtn,
                  done
                    ? { borderColor: theme.success, borderWidth: 1 }
                    : { backgroundColor: theme.accentBtn }
                ]}
              >
                {done ? <Check size={16} color={theme.success} /> : <Zap size={16} color={theme.onPrimary} />}
                <Text numberOfLines={2} style={[styles.actionBtnText, { color: done ? theme.success : theme.onPrimary }]}>
                  {done ? 'Done' : button}
                </Text>
              </Pressable>
            </View>
          )
        })}
        {a.followUps.length > 0 && (
          <View style={styles.chipRow}>
            {a.followUps.slice(0, 3).map((q) => (
              <Pressable
                key={q}
                onPress={() => void ask(q)}
                disabled={busy}
                accessibilityRole="button"
                style={[styles.chip, { borderColor: theme.borderStrong, opacity: busy ? 0.5 : 1 }]}
              >
                <Text style={[styles.chipText, { color: theme.accentText }]}>{q}</Text>
              </Pressable>
            ))}
          </View>
        )}
        <Text style={[styles.provider, { color: theme.textMuted }]}>
          {a.providerLabel}
          {a.usedCloudFailover ? ' · cloud fallback' : ''}
        </Text>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ScreenHeader
        theme={theme}
        title="Inbox Assistant"
        subtitle={isDemoMode ? 'Sample answers' : paired ? 'Answered by your computer’s private AI' : undefined}
        right={
          turns.length > 0 ? (
            <Pressable
              onPress={() => {
                setTurns([])
                setDoneActions(new Set())
              }}
              accessibilityRole="button"
              accessibilityLabel="Start a new conversation"
              style={styles.headerBtn}
            >
              <RotateCcw size={19} color={theme.textSecondary} />
            </Pressable>
          ) : undefined
        }
      />
      {!available ? (
        <View style={styles.empty}>
          <MonitorSmartphone size={42} color={theme.textMuted} strokeWidth={1.6} />
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>Pair with your computer to use the assistant</Text>
          <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
            The assistant runs on the private AI set up in EveryBox on your computer, so your mail is never sent to a
            service you did not choose. Pair this device with it and the assistant answers here.
          </Text>
          <Pressable
            onPress={() => router.push('/pair-desktop')}
            accessibilityRole="button"
            style={[styles.actionBtn, styles.emptyBtn, { backgroundColor: theme.accentBtn }]}
          >
            <Text style={[styles.actionBtnText, { color: theme.onPrimary }]}>Pair with EveryBox Desktop</Text>
          </Pressable>
        </View>
      ) : (
        <>
          <ScrollView ref={scroller} contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
            <View style={styles.column}>
              {turns.length === 0 && (
                <View style={styles.intro}>
                  <Sparkles size={34} color={theme.accentText} strokeWidth={1.7} />
                  <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>Ask about your mail and calendar</Text>
                  <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
                    Follow-up questions keep the thread of the conversation. Anything it offers to do waits for your tap.
                  </Text>
                  <View style={styles.starters}>
                    {STARTERS.map((q) => (
                      <Pressable
                        key={q}
                        onPress={() => void ask(q)}
                        accessibilityRole="button"
                        style={[styles.starter, { borderColor: theme.borderStrong, backgroundColor: theme.bgElevated }]}
                      >
                        <Text style={[styles.starterText, { color: theme.textPrimary }]}>{q}</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              )}
              {turns.map((turn) => (
                <View key={turn.id} style={styles.turn}>
                  <View style={[styles.question, { backgroundColor: theme.accentBtn }]}>
                    <Text style={[styles.answerText, { color: theme.onPrimary }]}>{turn.question}</Text>
                  </View>
                  {renderAnswer(turn)}
                </View>
              ))}
            </View>
          </ScrollView>
          <View
            style={[
              styles.inputBar,
              { borderTopColor: theme.borderSubtle, backgroundColor: theme.bgMain, paddingBottom: insets.bottom + 10 }
            ]}
          >
            <View style={styles.inputColumn}>
              <TextInput
                value={input}
                onChangeText={setInput}
                placeholder="Ask about your mail…"
                placeholderTextColor={theme.textMuted}
                accessibilityLabel="Your question"
                multiline
                maxLength={2000}
                onSubmitEditing={() => void ask(input)}
                style={[styles.input, { color: theme.textPrimary, borderColor: theme.borderStrong, backgroundColor: theme.bgElevated }]}
              />
              <Pressable
                onPress={() => void ask(input)}
                disabled={busy || !input.trim()}
                accessibilityRole="button"
                accessibilityLabel="Send question"
                style={[styles.send, { backgroundColor: theme.accentBtn, opacity: busy || !input.trim() ? 0.45 : 1 }]}
              >
                <ArrowUp size={20} color={theme.onPrimary} strokeWidth={2.4} />
              </Pressable>
            </View>
          </View>
        </>
      )}
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  headerBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 16, alignItems: 'center', flexGrow: 1 },
  column: { width: '100%', maxWidth: 760, gap: 18 },
  intro: { alignItems: 'center', gap: 8, paddingTop: 32 },
  starters: { alignSelf: 'stretch', gap: 8, marginTop: 14 },
  starter: { minHeight: 48, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, justifyContent: 'center' },
  starterText: { fontSize: 14.5, fontWeight: '600' },
  turn: { gap: 8 },
  question: { alignSelf: 'flex-end', maxWidth: '88%', borderRadius: 16, borderBottomRightRadius: 5, paddingHorizontal: 14, paddingVertical: 10 },
  bubble: { alignSelf: 'stretch', borderRadius: 16, borderBottomLeftRadius: 5, borderWidth: 1, padding: 14, gap: 10 },
  thinking: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start' },
  answerText: { fontSize: 15, lineHeight: 22 },
  meta: { fontSize: 12.5, lineHeight: 17 },
  provider: { fontSize: 11.5 },
  card: { borderRadius: 11, borderWidth: 1, padding: 11, gap: 3 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cardSender: { flex: 1, fontSize: 13.5, fontWeight: '700' },
  cardSubject: { fontSize: 14, fontWeight: '600' },
  badge: { fontSize: 11.5, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4 },
  actionBlock: { gap: 5 },
  actionTitle: { fontSize: 14, fontWeight: '700' },
  actionBtn: {
    minHeight: 46,
    borderRadius: 11,
    paddingHorizontal: 14,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  actionBtnText: { fontSize: 14.5, fontWeight: '700', flexShrink: 1 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    minHeight: 40,
    borderRadius: 20,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start'
  },
  chipText: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 28 },
  emptyTitle: { fontSize: 18, fontWeight: '700', textAlign: 'center' },
  emptyText: { fontSize: 14, lineHeight: 20, textAlign: 'center', maxWidth: 520 },
  emptyBtn: { marginTop: 10, alignSelf: 'center' },
  inputBar: { borderTopWidth: 1, paddingTop: 10, paddingHorizontal: 12, alignItems: 'center' },
  inputColumn: { width: '100%', maxWidth: 760, flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  input: { flex: 1, minHeight: 46, maxHeight: 130, borderRadius: 14, borderWidth: 1, paddingHorizontal: 14, paddingVertical: 11, fontSize: 15 },
  send: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center' }
})
