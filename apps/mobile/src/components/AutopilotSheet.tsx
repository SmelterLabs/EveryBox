// Autopilot rules: see, switch, write and delete the rules EveryBox on the computer runs on
// incoming mail. The rules live on the computer, which is also what runs them.
import React, { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { Plus, Sparkles, Trash2, Zap } from 'lucide-react-native'
import type { AutopilotAction, AutopilotCondition, AutopilotRule, EveryBoxThemeTokens } from '@everybox/shared'
import { SheetModal } from './calendar/SheetModal'
import {
  RULE_ACTION_OPTIONS,
  blankRuleDraft,
  cleanRuleDraft,
  describeRuleActions,
  describeRuleConditions,
  ruleDraftError,
  type RuleDraft
} from '../data/workflowLogic'
import { companionAutopilotRules, compileCompanionRule } from '../sync/companionClient'
import { useMobileStore } from '../store/useMobileStore'
import { desktopLink } from '../store/useWorkflowStore'

function demoRules(): AutopilotRule[] {
  const now = Date.now()
  return [
    {
      id: 'demo-rule-news',
      name: 'Tidy newsletters',
      prompt: 'Archive newsletters after a week',
      enabled: true,
      conditions: { category: 'updates', olderThanHours: 168 },
      actions: [{ type: 'markRead' }, { type: 'archive' }],
      runCount: 42,
      lastRunAt: now - 3 * 3_600_000,
      createdAt: now - 30 * 86_400_000,
      source: 'manual'
    },
    {
      id: 'demo-rule-invoices',
      name: 'Star invoices',
      prompt: '',
      enabled: false,
      conditions: { subjectContains: 'invoice' },
      actions: [{ type: 'star' }],
      runCount: 7,
      lastRunAt: null,
      createdAt: now - 12 * 86_400_000,
      source: 'manual'
    }
  ]
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const AutopilotSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
}> = ({ visible, theme, onClose }) => {
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const [rules, setRules] = useState<AutopilotRule[]>([])
  const [paired, setPaired] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<RuleDraft | null>(null)
  const [describe, setDescribe] = useState('')
  const [busy, setBusy] = useState<'save' | 'compile' | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setError(null)
    if (isDemoMode) {
      setPaired(true)
      setRules((current) => (current.length > 0 ? current : demoRules()))
      return
    }
    const link = desktopLink()
    setPaired(Boolean(link))
    if (!link) return
    setLoading(true)
    try {
      setRules(await companionAutopilotRules(link.channel))
    } catch (err) {
      setError(`EveryBox on your computer could not be reached: ${errorText(err)}`)
    } finally {
      setLoading(false)
    }
  }, [isDemoMode])

  useEffect(() => {
    if (!visible) return
    setDraft(null)
    setDescribe('')
    void load()
  }, [visible, load])

  /** Sends one change to the computer and shows the rules it answers with. */
  const change = async (
    request: Parameters<typeof companionAutopilotRules>[1],
    apply: (current: AutopilotRule[]) => AutopilotRule[]
  ): Promise<boolean> => {
    setError(null)
    if (isDemoMode) {
      setRules(apply)
      return true
    }
    const link = desktopLink()
    if (!link) {
      setError('Pair this device with EveryBox on your computer again to change rules.')
      return false
    }
    try {
      setRules(await companionAutopilotRules(link.channel, request))
      return true
    } catch (err) {
      setError(errorText(err))
      return false
    }
  }

  const toggle = (rule: AutopilotRule, enabled: boolean): void => {
    void Haptics.selectionAsync()
    // Shown at once; put back if the computer does not take it
    setRules((list) => list.map((r) => (r.id === rule.id ? { ...r, enabled } : r)))
    void change({ toggle: rule.id, enabled }, (list) => list).then((ok) => {
      if (!ok) setRules((list) => list.map((r) => (r.id === rule.id ? { ...r, enabled: rule.enabled } : r)))
    })
  }

  const save = async (): Promise<void> => {
    if (!draft || busy) return
    const problem = ruleDraftError(draft)
    if (problem) {
      setError(problem)
      return
    }
    const clean = cleanRuleDraft(draft)
    setBusy('save')
    const ok = await change({ save: { ...clean, id: clean.id ?? '' } }, (list) =>
      clean.id
        ? list.map((r) => (r.id === clean.id ? { ...r, ...clean, id: r.id } : r))
        : [...list, { ...clean, id: `demo-rule-${Date.now()}`, runCount: 0, lastRunAt: null, createdAt: Date.now(), source: 'manual' }]
    )
    setBusy(null)
    if (!ok) return
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    setDraft(null)
  }

  const confirmDelete = (id: string, name: string): void => {
    Alert.alert(`Delete "${name}"?`, 'The rule stops running. Mail it already handled stays where it is.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete rule',
        style: 'destructive',
        onPress: () => {
          void change({ deleteId: id }, (list) => list.filter((r) => r.id !== id)).then((ok) => {
            if (ok) setDraft(null)
          })
        }
      }
    ])
  }

  const compile = async (): Promise<void> => {
    const prompt = describe.trim()
    if (!prompt || busy || !draft) return
    if (isDemoMode) {
      setDraft({
        ...draft,
        name: prompt.slice(0, 40),
        prompt,
        conditions: { category: 'updates' },
        actions: [{ type: 'markRead' }, { type: 'archive' }]
      })
      return
    }
    const link = desktopLink()
    if (!link) return
    setBusy('compile')
    setError(null)
    try {
      const { rule } = await compileCompanionRule(link.channel, prompt)
      const r = rule as Partial<AutopilotRule>
      setDraft({
        ...draft,
        name: typeof r.name === 'string' && r.name ? r.name : prompt.slice(0, 40),
        prompt,
        conditions: (r.conditions as AutopilotCondition) ?? {},
        actions: Array.isArray(r.actions) && r.actions.length > 0 ? (r.actions as AutopilotAction[]) : draft.actions
      })
    } catch (err) {
      setError(`The rule could not be drafted: ${errorText(err)}`)
    } finally {
      setBusy(null)
    }
  }

  const field = (
    label: string,
    value: string | undefined,
    placeholder: string,
    onChange: (text: string) => void
  ): React.ReactNode => (
    <>
      <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>{label}</Text>
      <TextInput
        value={value ?? ''}
        onChangeText={(text) => {
          setError(null)
          onChange(text)
        }}
        placeholder={placeholder}
        placeholderTextColor={theme.textMuted}
        accessibilityLabel={label}
        autoCapitalize="none"
        style={[styles.input, { color: theme.textPrimary, borderColor: theme.borderStrong, backgroundColor: theme.bgMain }]}
      />
    </>
  )

  if (draft) {
    const c = draft.conditions
    const setCondition = (patch: Partial<AutopilotCondition>): void => setDraft({ ...draft, conditions: { ...c, ...patch } })
    const move = draft.actions.find((a) => a.type === 'moveToFolder')
    // Conditions this form has no field for are kept as they are and named, so nothing is lost on save
    const kept = describeRuleConditions({
      bundle: c.bundle,
      hasSignInCode: c.hasSignInCode,
      olderThanHours: c.olderThanHours,
      aiPrompt: c.aiPrompt
    })
    const hasKept = Boolean(c.bundle || c.hasSignInCode || c.olderThanHours || c.aiPrompt)
    return (
      <SheetModal visible={visible} title={draft.id ? 'Edit rule' : 'New rule'} theme={theme} onClose={onClose}>
        {!draft.id && (
          <View style={[styles.describeBox, { borderColor: theme.borderSubtle, backgroundColor: theme.bgMain }]}>
            <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>Describe it in your own words</Text>
            <TextInput
              value={describe}
              onChangeText={setDescribe}
              placeholder="For example: archive newsletters after a week"
              placeholderTextColor={theme.textMuted}
              accessibilityLabel="Describe the rule"
              multiline
              style={[styles.input, styles.multiline, { color: theme.textPrimary, borderColor: theme.borderStrong, backgroundColor: theme.bgElevated }]}
            />
            <Pressable
              onPress={() => void compile()}
              disabled={!describe.trim() || busy !== null}
              accessibilityRole="button"
              style={[styles.outlineBtn, { borderColor: theme.borderStrong, opacity: !describe.trim() || busy ? 0.5 : 1 }]}
            >
              {busy === 'compile' ? <ActivityIndicator size="small" color={theme.accent} /> : <Sparkles size={16} color={theme.accentText} />}
              <Text style={[styles.btnText, { color: theme.textPrimary }]}>Fill in the rule from this</Text>
            </Pressable>
          </View>
        )}
        {field('Name', draft.name, 'For example: Tidy newsletters', (name) => setDraft({ ...draft, name }))}
        <Text style={[styles.sectionLabel, { color: theme.textPrimary }]}>Which mail</Text>
        {field('From contains', c.fromContains, 'A name, address or domain', (v) => setCondition({ fromContains: v }))}
        {field('Subject contains', c.subjectContains, 'A word or phrase', (v) => setCondition({ subjectContains: v }))}
        {field('Text contains', c.bodyContains, 'A word or phrase', (v) => setCondition({ bodyContains: v }))}
        <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>Kind of mail</Text>
        <View style={styles.chipRow}>
          {(
            [
              { value: undefined, label: 'Any' },
              { value: 'people', label: 'From people' },
              { value: 'updates', label: 'Updates and newsletters' }
            ] as const
          ).map((opt) => {
            const on = c.category === opt.value
            return (
              <Pressable
                key={opt.label}
                onPress={() => {
                  setError(null)
                  setCondition({ category: opt.value })
                }}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                style={[styles.chip, { borderColor: on ? theme.accent : theme.borderStrong, backgroundColor: on ? theme.accentSoft : 'transparent' }]}
              >
                <Text style={[styles.chipText, { color: on ? theme.accentText : theme.textPrimary }]}>{opt.label}</Text>
              </Pressable>
            )
          })}
        </View>
        {hasKept && (
          <Text style={[styles.note, { color: theme.textSecondary }]}>
            Also kept from this rule: {kept.replace(/^Mail /, '')}. Change these on your computer.
          </Text>
        )}
        <Text style={[styles.sectionLabel, { color: theme.textPrimary }]}>What happens to it</Text>
        <View style={styles.chipRow}>
          {RULE_ACTION_OPTIONS.map((opt) => {
            const on = draft.actions.some((a) => a.type === opt.type)
            return (
              <Pressable
                key={opt.type}
                onPress={() => {
                  setError(null)
                  setDraft({
                    ...draft,
                    actions: on ? draft.actions.filter((a) => a.type !== opt.type) : [...draft.actions, { type: opt.type }]
                  })
                }}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                style={[styles.chip, { borderColor: on ? theme.accent : theme.borderStrong, backgroundColor: on ? theme.accentSoft : 'transparent' }]}
              >
                <Text style={[styles.chipText, { color: on ? theme.accentText : theme.textPrimary }]}>{opt.label}</Text>
              </Pressable>
            )
          })}
        </View>
        {move &&
          field('Folder to move to', move.folderName, 'A folder name', (folderName) =>
            setDraft({ ...draft, actions: draft.actions.map((a) => (a.type === 'moveToFolder' ? { ...a, folderName } : a)) })
          )}
        {error && (
          <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
            {error}
          </Text>
        )}
        <Pressable
          onPress={() => void save()}
          disabled={busy !== null}
          accessibilityRole="button"
          style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: busy ? 0.6 : 1 }]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>{busy === 'save' ? 'Saving…' : 'Save rule'}</Text>
        </Pressable>
        <View style={styles.footerRow}>
          <Pressable
            onPress={() => {
              setDraft(null)
              setError(null)
            }}
            accessibilityRole="button"
            style={styles.textBtn}
          >
            <Text style={[styles.btnText, { color: theme.textSecondary }]}>All rules</Text>
          </Pressable>
          {draft.id && (
            <Pressable onPress={() => confirmDelete(draft.id as string, draft.name)} accessibilityRole="button" style={styles.textBtn}>
              <Trash2 size={15} color={theme.danger} />
              <Text style={[styles.btnText, { color: theme.danger }]}>Delete</Text>
            </Pressable>
          )}
        </View>
      </SheetModal>
    )
  }

  return (
    <SheetModal visible={visible} title="Autopilot rules" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        Rules handle incoming mail for you. EveryBox on your computer keeps them and runs them, so they work while
        it is open.
      </Text>
      {!paired && (
        <Text style={[styles.note, { color: theme.textSecondary }]}>
          Pair this device with EveryBox on your computer to see and change your rules here.
        </Text>
      )}
      {loading && rules.length === 0 && <ActivityIndicator color={theme.accent} />}
      {paired && !loading && rules.length === 0 && !error && (
        <Text style={[styles.note, { color: theme.textMuted }]}>No rules yet.</Text>
      )}
      <View style={styles.list}>
        {rules.map((rule) => (
          <View key={rule.id} style={[styles.ruleRow, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
            <Pressable
              onPress={() => {
                setError(null)
                setDraft({
                  id: rule.id,
                  name: rule.name,
                  prompt: rule.prompt,
                  enabled: rule.enabled,
                  conditions: rule.conditions,
                  actions: rule.actions
                })
              }}
              accessibilityRole="button"
              accessibilityLabel={`Edit rule ${rule.name}. ${describeRuleConditions(rule.conditions)}. Then: ${describeRuleActions(rule.actions)}`}
              style={styles.ruleMain}
            >
              <View style={styles.ruleHead}>
                <Zap size={14} color={rule.enabled ? theme.amber : theme.textMuted} />
                <Text numberOfLines={1} style={[styles.ruleName, { color: theme.textPrimary }]}>
                  {rule.name}
                </Text>
              </View>
              <Text numberOfLines={2} style={[styles.small, { color: theme.textSecondary }]}>
                {describeRuleConditions(rule.conditions)}
              </Text>
              <Text numberOfLines={1} style={[styles.small, { color: theme.textSecondary }]}>
                Then: {describeRuleActions(rule.actions)}
              </Text>
              <Text style={[styles.small, { color: theme.textMuted }]}>
                {rule.runCount === 0 ? 'Has not run yet' : `Ran ${rule.runCount} time${rule.runCount === 1 ? '' : 's'}`}
                {rule.source === 'learned' ? ' · learned from what you do' : ''}
              </Text>
            </Pressable>
            <Switch
              value={rule.enabled}
              onValueChange={(on) => toggle(rule, on)}
              accessibilityLabel={`${rule.name} is ${rule.enabled ? 'on' : 'off'}`}
              trackColor={{ true: theme.accent, false: theme.borderStrong }}
            />
          </View>
        ))}
      </View>
      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
      {paired && (
        <Pressable
          onPress={() => {
            setError(null)
            setDescribe('')
            setDraft(blankRuleDraft())
          }}
          accessibilityRole="button"
          style={[styles.outlineBtn, { borderColor: theme.borderStrong }]}
        >
          <Plus size={16} color={theme.textPrimary} />
          <Text style={[styles.btnText, { color: theme.textPrimary }]}>New rule</Text>
        </Pressable>
      )}
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  lead: { fontSize: 13, lineHeight: 18 },
  note: { fontSize: 12.5, lineHeight: 18 },
  small: { fontSize: 12.5, lineHeight: 17 },
  list: { gap: 8 },
  ruleRow: { borderRadius: 12, borderWidth: 1, paddingLeft: 12, paddingRight: 8, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  ruleMain: { flex: 1, gap: 2, minHeight: 44, justifyContent: 'center' },
  ruleHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  ruleName: { flex: 1, fontSize: 14.5, fontWeight: '700' },
  describeBox: { borderRadius: 12, borderWidth: 1, padding: 12, gap: 8 },
  sectionLabel: { fontSize: 14, fontWeight: '700', marginTop: 6 },
  fieldLabel: { fontSize: 12, fontWeight: '700' },
  input: { minHeight: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 12, fontSize: 15 },
  multiline: { minHeight: 64, paddingVertical: 10, textAlignVertical: 'top' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { minHeight: 40, borderRadius: 20, borderWidth: 1, paddingHorizontal: 14, justifyContent: 'center' },
  chipText: { fontSize: 13.5, fontWeight: '600' },
  error: { fontSize: 12.5, fontWeight: '600' },
  primaryBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  outlineBtn: { minHeight: 46, borderRadius: 11, borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  btnText: { fontSize: 14, fontWeight: '600' },
  textBtn: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 },
  footerRow: { flexDirection: 'row', justifyContent: 'space-between' }
})
