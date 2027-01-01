import React, { useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { RECURRENCE_OPTIONS, type Account, type EveryBoxThemeTokens } from '@everybox/shared'
import { canRepeatEvents } from '../../sync/calendarSync'
import { AccountBadge } from '../AccountBadge'
import { SheetModal } from './SheetModal'
import { WhenPicker, rangeFromWhen, whenFromRange, type WhenValue } from './WhenPicker'

export interface EventFormValues {
  accountId?: string
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  location: string
  description: string
  recurrence?: string
}

/** What the form opens with: an existing event when editing, a suggested time when creating. */
export interface EventFormInitial {
  title?: string
  startAt: number
  endAt: number
  allDay?: boolean
  location?: string
  description?: string
  accountId?: string
}

/**
 * The form for a new event and for editing one. When editing, the calendar it belongs to is fixed
 * and shown by name; guests are left as they are.
 */
export const EventFormSheet: React.FC<{
  visible: boolean
  mode: 'create' | 'edit'
  theme: EveryBoxThemeTokens
  initial: EventFormInitial
  /** The accounts a new event can be created in. */
  accounts?: Account[]
  /** Names the calendar being edited. */
  calendarName?: string
  accentColor?: string
  onClose: () => void
  /** Resolves true when saved; the sheet stays open on false so nothing typed is lost. */
  onSubmit: (values: EventFormValues) => Promise<boolean>
}> = ({ visible, mode, theme, initial, accounts = [], calendarName, accentColor, onClose, onSubmit }) => {
  const [title, setTitle] = useState('')
  const [location, setLocation] = useState('')
  const [description, setDescription] = useState('')
  const [accountId, setAccountId] = useState('')
  const [when, setWhen] = useState<WhenValue>(() => whenFromRange(initial.startAt, initial.endAt, Boolean(initial.allDay)))
  const [recurrence, setRecurrence] = useState('')
  const [saving, setSaving] = useState(false)
  const canRepeat = mode === 'create' && canRepeatEvents(accounts.find((a) => a.id === accountId))

  useEffect(() => {
    if (!visible) return
    setTitle(initial.title ?? '')
    setLocation(initial.location ?? '')
    setDescription(initial.description ?? '')
    setAccountId(initial.accountId ?? accounts[0]?.id ?? '')
    setRecurrence('')
    setWhen(whenFromRange(initial.startAt, initial.endAt, Boolean(initial.allDay)))
    setSaving(false)
    // The form is filled once each time it opens; later prop changes must not wipe what was typed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  const canSave = title.trim().length > 0 && !saving
  const submit = async (): Promise<void> => {
    if (!canSave) return
    setSaving(true)
    const ok = await onSubmit({
      accountId: accountId || undefined,
      title: title.trim(),
      ...rangeFromWhen(when),
      allDay: when.allDay,
      location: location.trim(),
      description: description.trim(),
      recurrence: (canRepeat && recurrence) || undefined
    })
    setSaving(false)
    if (ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      onClose()
    }
  }

  const input = {
    borderColor: theme.borderStrong,
    backgroundColor: theme.bgMain,
    color: theme.textPrimary
  }

  return (
    <SheetModal
      visible={visible}
      title={mode === 'edit' ? 'Edit event' : 'New event'}
      theme={theme}
      accentColor={accentColor}
      onClose={onClose}
    >
      <TextInput
        value={title}
        onChangeText={setTitle}
        placeholder="Event title"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Event title"
        maxLength={500}
        style={[styles.input, styles.titleInput, input]}
      />

      {mode === 'create' && accounts.length > 1 && (
        <View style={styles.block}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Calendar</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {accounts.map((acc) => {
              const active = accountId === acc.id
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setAccountId(acc.id)
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.accountChip,
                    {
                      backgroundColor: active ? theme.accentSoft : theme.bgMain,
                      borderColor: active ? theme.accent : theme.borderSubtle
                    }
                  ]}
                >
                  <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                  <Text style={[styles.chipText, { color: active ? theme.accentText : theme.textSecondary }]}>
                    {acc.name}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      )}
      {mode === 'edit' && calendarName ? (
        <Text style={[styles.hint, { color: theme.textMuted }]}>On the {calendarName} calendar</Text>
      ) : null}

      <WhenPicker value={when} onChange={setWhen} theme={theme} />

      {canRepeat && (
        <View style={styles.block}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Repeat</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {RECURRENCE_OPTIONS.map((opt) => {
              const active = recurrence === opt.value
              return (
                <Pressable
                  key={opt.label}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setRecurrence(opt.value)
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.accountChip,
                    {
                      backgroundColor: active ? theme.accentSoft : theme.bgMain,
                      borderColor: active ? theme.accent : theme.borderSubtle
                    }
                  ]}
                >
                  <Text style={[styles.chipText, { color: active ? theme.accentText : theme.textSecondary }]}>{opt.label}</Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      )}

      <TextInput
        value={location}
        onChangeText={setLocation}
        placeholder="Location or meeting link (optional)"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Location or meeting link"
        maxLength={500}
        style={[styles.input, input]}
      />
      <TextInput
        value={description}
        onChangeText={setDescription}
        placeholder="Notes (optional)"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Notes"
        multiline
        maxLength={4000}
        style={[styles.input, styles.notesInput, input]}
      />

      <Pressable
        onPress={() => void submit()}
        disabled={!canSave}
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSave }}
        style={[styles.saveBtn, { backgroundColor: theme.accentBtn, opacity: canSave ? 1 : 0.5 }]}
      >
        <Text style={[styles.saveText, { color: theme.onPrimary }]}>
          {saving ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Save event'}
        </Text>
      </Pressable>
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  block: { gap: 6 },
  label: { fontSize: 12, fontWeight: '600' },
  hint: { fontSize: 12.5 },
  input: { minHeight: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 12, fontSize: 14 },
  titleInput: { fontSize: 15.5, fontWeight: '600' },
  notesInput: { minHeight: 72, paddingTop: 10, textAlignVertical: 'top' },
  chipRow: { gap: 8 },
  accountChip: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  chipText: { fontSize: 12.5, fontWeight: '700' },
  saveBtn: { height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontSize: 14.5, fontWeight: '700' }
})
