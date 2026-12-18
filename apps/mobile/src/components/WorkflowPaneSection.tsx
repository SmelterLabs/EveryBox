import React, { useEffect, useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as Haptics from 'expo-haptics'
import { AlarmClock, ListChecks, Newspaper, Plus, Settings2, Sparkles } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../store/useMobileStore'
import { useWorkflowStore } from '../store/useWorkflowStore'
import { dueReminders } from '../data/workflowLogic'

/**
 * The folder pane's workspaces and tools: switch between saved sets of accounts, and reach
 * triage, subscriptions, the assistant and what is snoozed or due.
 */
export const WorkflowPaneSection: React.FC<{ onNavigate?: () => void }> = ({ onNavigate }) => {
  const router = useRouter()
  const themeId = useMobileStore((s) => s.themeId)
  const workspaces = useWorkflowStore((s) => s.workspaces)
  const activeId = useWorkflowStore((s) => s.activeWorkspaceId)
  const snoozed = useWorkflowStore((s) => s.snoozed)
  const reminders = useWorkflowStore((s) => s.reminders)
  const setActiveWorkspace = useWorkflowStore((s) => s.setActiveWorkspace)
  const setOpenPanel = useWorkflowStore((s) => s.setOpenPanel)
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded)
  const theme = getThemeTokens(themeId)

  useEffect(() => ensureLoaded(), [ensureLoaded])
  const [now] = useState(() => Date.now())
  const waiting = useMemo(
    () => Object.values(snoozed).filter((until) => until > now).length + reminders.length,
    [snoozed, reminders, now]
  )
  const due = useMemo(() => dueReminders(reminders, now).length, [reminders, now])

  const go = (fn: () => void): void => {
    void Haptics.selectionAsync()
    fn()
    onNavigate?.()
  }

  const tools = [
    { key: 'triage', label: 'Triage', icon: ListChecks, onPress: () => router.push('/triage') },
    { key: 'subscriptions', label: 'Subscriptions', icon: Newspaper, onPress: () => router.push('/subscriptions') },
    { key: 'assistant', label: 'Inbox Assistant', icon: Sparkles, onPress: () => router.push('/assistant') },
    { key: 'snoozed', label: 'Snoozed and reminders', icon: AlarmClock, onPress: () => setOpenPanel('snoozed') }
  ]

  return (
    <View>
      <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>Workspaces</Text>
      {workspaces.map((w) => {
        const active = w.id === activeId
        return (
          <Pressable
            key={w.id}
            onPress={() => go(() => setActiveWorkspace(active ? null : w.id))}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`Workspace ${w.name}${active ? ', showing now. Tap to show all accounts' : ''}`}
            style={[styles.row, active && { backgroundColor: theme.bgSelected }]}
          >
            <View style={styles.iconSlot}>
              <View style={[styles.swatch, { backgroundColor: w.color }]} />
            </View>
            <Text numberOfLines={1} style={[styles.rowLabel, { color: theme.textPrimary }]}>
              {w.name}
            </Text>
            {active && <Text style={[styles.rowCount, { color: theme.accentText }]}>On</Text>}
          </Pressable>
        )
      })}
      <Pressable
        onPress={() => go(() => setOpenPanel(workspaces.length === 0 ? 'new-workspace' : 'workspaces'))}
        accessibilityRole="button"
        style={styles.row}
      >
        <View style={styles.iconSlot}>
          {workspaces.length === 0 ? (
            <Plus size={17} color={theme.textSecondary} strokeWidth={2.2} />
          ) : (
            <Settings2 size={17} color={theme.textSecondary} strokeWidth={2} />
          )}
        </View>
        <Text style={[styles.rowLabel, { color: theme.textSecondary }]}>
          {workspaces.length === 0 ? 'New workspace' : 'Manage workspaces'}
        </Text>
      </Pressable>

      <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>Tools</Text>
      {tools.map((tool) => {
        const Icon = tool.icon
        const count = tool.key === 'snoozed' ? waiting : 0
        return (
          <Pressable
            key={tool.key}
            onPress={() => go(tool.onPress)}
            accessibilityRole="button"
            accessibilityLabel={
              tool.key === 'snoozed' && due > 0 ? `${tool.label}, ${due} due now` : tool.label
            }
            style={styles.row}
          >
            <View style={styles.iconSlot}>
              <Icon size={18} color={theme.textSecondary} strokeWidth={2} />
            </View>
            <Text numberOfLines={1} style={[styles.rowLabel, { color: theme.textPrimary }]}>
              {tool.label}
            </Text>
            {count > 0 && (
              <Text style={[styles.rowCount, { color: due > 0 ? theme.amber : theme.textMuted }]}>{count}</Text>
            )}
          </Pressable>
        )
      })}
    </View>
  )
}

// Matches the folder pane's own rows, which this sits between
const styles = StyleSheet.create({
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 6
  },
  row: {
    minHeight: 48,
    marginHorizontal: 8,
    paddingHorizontal: 14,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12
  },
  rowLabel: { flex: 1, fontSize: 14.5, fontWeight: '600' },
  rowCount: { fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'] },
  iconSlot: { width: 20, alignItems: 'center' },
  swatch: { width: 13, height: 13, borderRadius: 4 }
})
