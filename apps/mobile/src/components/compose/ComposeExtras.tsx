// The composer's helpers: who to offer while a recipient is typed, the files attached to the
// message, when to send it, and the snippets that can be dropped into it.
import React, { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { Clock, FileText, Paperclip, X } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'
import {
  activeRecipientToken,
  enteredRecipients,
  formatBytes,
  formatScheduleLabel,
  schedulePresets,
  scheduleTimeError,
  type ContactSuggestion,
  type OutgoingAttachment,
  type Snippet
} from '../../data/composeLogic'
import { suggestContacts } from '../../store/useExtrasStore'
import { SheetModal } from '../calendar/SheetModal'
import { WhenPicker, rangeFromWhen, whenFromRange, type WhenValue } from '../calendar/WhenPicker'

/** The people matching what is being typed in one recipient field. */
export function useRecipientSuggestions(
  fieldText: string,
  active: boolean,
  sendingAccount: { id: string; email: string } | undefined
): ContactSuggestion[] {
  const ownEmail = sendingAccount?.email ?? ''
  const accountId = sendingAccount?.id ?? ''
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([])
  const token = active ? activeRecipientToken(fieldText) : ''
  useEffect(() => {
    let live = true
    if (token.length < 1) {
      setSuggestions([])
      return
    }
    const exclude = [...enteredRecipients(fieldText.slice(0, fieldText.length - token.length)), ownEmail]
    // A short wait, so each keystroke does not start a search of its own
    const timer = setTimeout(() => {
      void suggestContacts(accountId, token, exclude, (more) => {
        if (live) setSuggestions(more)
      }).then((list) => {
        if (live) setSuggestions(list)
      })
    }, 120)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // The text before the token only changes together with the token
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, ownEmail, accountId])
  return suggestions
}

export const RecipientSuggestions: React.FC<{
  theme: EveryBoxThemeTokens
  suggestions: ContactSuggestion[]
  onPick: (email: string) => void
}> = ({ theme, suggestions, onPick }) => {
  if (suggestions.length === 0) return null
  return (
    <View
      accessibilityLabel="Suggested recipients"
      style={[styles.suggestBox, { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }]}
    >
      {suggestions.map((c) => (
        <Pressable
          key={c.email}
          onPress={() => {
            void Haptics.selectionAsync()
            onPick(c.email)
          }}
          accessibilityRole="button"
          accessibilityLabel={c.name ? `Add ${c.name}, ${c.email}` : `Add ${c.email}`}
          style={({ pressed }) => [styles.suggestRow, { backgroundColor: pressed ? theme.bgMain : 'transparent' }]}
        >
          <View style={[styles.suggestAvatar, { backgroundColor: theme.accentSoft }]}>
            <Text style={[styles.suggestAvatarText, { color: theme.accentText }]}>
              {(c.name || c.email).trim().charAt(0).toUpperCase()}
            </Text>
          </View>
          <View style={styles.suggestTextWrap}>
            {Boolean(c.name) && (
              <Text numberOfLines={1} style={[styles.suggestName, { color: theme.textPrimary }]}>
                {c.name}
              </Text>
            )}
            <Text
              numberOfLines={1}
              style={[c.name ? styles.suggestEmail : styles.suggestName, { color: c.name ? theme.textMuted : theme.textPrimary }]}
            >
              {c.email}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  )
}

export const AttachmentStrip: React.FC<{
  theme: EveryBoxThemeTokens
  files: OutgoingAttachment[]
  maxBytes: number
  onRemove: (uri: string) => void
}> = ({ theme, files, maxBytes, onRemove }) => {
  if (files.length === 0) return null
  const total = files.reduce((sum, f) => sum + f.size, 0)
  return (
    <View style={[styles.attWrap, { borderBottomColor: theme.borderSubtle }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.attRow}>
        {files.map((f) => (
          <View key={f.uri} style={[styles.attChip, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
            <Paperclip size={13} color={theme.accentText} />
            <Text numberOfLines={1} style={[styles.attName, { color: theme.textPrimary }]}>
              {f.name}
            </Text>
            <Text style={[styles.attSize, { color: theme.textMuted }]}>{formatBytes(f.size)}</Text>
            <Pressable
              onPress={() => onRemove(f.uri)}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${f.name}`}
              hitSlop={10}
              style={styles.attRemove}
            >
              <X size={14} color={theme.textSecondary} />
            </Pressable>
          </View>
        ))}
      </ScrollView>
      <Text style={[styles.attTotal, { color: theme.textMuted }]}>
        {files.length === 1 ? '1 file' : `${files.length} files`} · {formatBytes(total)} of {formatBytes(maxBytes)}
      </Text>
    </View>
  )
}

export const ScheduleSendSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  /** The time already chosen, when the sheet is opened to change it */
  current: number | null
  /** True when the message goes out through the desktop, which keeps it until the time comes */
  sentByDesktop: boolean
  onClose: () => void
  onPick: (at: number | null) => void
}> = ({ visible, theme, current, sentByDesktop, onClose, onPick }) => {
  const [now, setNow] = useState(() => Date.now())
  const [custom, setCustom] = useState<WhenValue | null>(null)
  useEffect(() => {
    if (!visible) return
    const t = Date.now()
    setNow(t)
    setCustom(current ? whenFromRange(current, current + 60_000, false) : null)
  }, [visible, current])

  const presets = useMemo(() => schedulePresets(now), [now])
  // The picker always shows a time (the first preset until another is chosen), so the button offers it
  const firstAt = presets[0]?.at ?? now + 3600_000
  const shown = custom ?? whenFromRange(firstAt, firstAt + 60_000, false)
  const customAt: number | null = rangeFromWhen(shown).startAt
  const customError = customAt !== null ? scheduleTimeError(customAt, Date.now()) : null

  const choose = (at: number | null): void => {
    void Haptics.selectionAsync()
    onPick(at)
    onClose()
  }

  return (
    <SheetModal visible={visible} title="Send later" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        {sentByDesktop
          ? 'EveryBox on your computer keeps the message and sends it at the time you pick. The computer needs to be on then.'
          : 'This device keeps the message and sends it at the time you pick. It needs to be on and online then.'}
      </Text>
      <View style={styles.presetList}>
        {presets.map((p) => (
          <Pressable
            key={p.key}
            onPress={() => choose(p.at)}
            accessibilityRole="button"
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
      <WhenPicker
        value={shown}
        onChange={setCustom}
        theme={theme}
        allowAllDay={false}
        showLength={false}
        startLabel="Time"
      />
      {customError && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {customError}
        </Text>
      )}
      <Pressable
        onPress={() => customAt !== null && !customError && choose(customAt)}
        disabled={customAt === null || Boolean(customError)}
        accessibilityRole="button"
        style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: customAt === null || customError ? 0.5 : 1 }]}
      >
        <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>
          {customAt !== null && !customError ? `Send ${formatScheduleLabel(customAt, now)}` : 'Pick a day and time above'}
        </Text>
      </Pressable>
      {current !== null && (
        <Pressable onPress={() => choose(null)} accessibilityRole="button" style={styles.textBtn}>
          <Text style={[styles.textBtnText, { color: theme.danger }]}>Send now instead</Text>
        </Pressable>
      )}
    </SheetModal>
  )
}

export const SnippetPickerSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  snippets: Snippet[]
  onClose: () => void
  onPick: (snippet: Snippet) => void
  onManage: () => void
}> = ({ visible, theme, snippets, onClose, onPick, onManage }) => (
  <SheetModal visible={visible} title="Insert a snippet" theme={theme} onClose={onClose}>
    {snippets.length === 0 ? (
      <View style={styles.emptyBox}>
        <FileText size={22} color={theme.textMuted} />
        <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No snippets yet</Text>
        <Text style={[styles.lead, { color: theme.textSecondary, textAlign: 'center' }]}>
          A snippet is text you reuse, like a standard reply or your address. Make one and it is a tap away here.
        </Text>
      </View>
    ) : (
      <View style={styles.presetList}>
        {snippets.map((s) => (
          <Pressable
            key={s.id}
            onPress={() => {
              void Haptics.selectionAsync()
              onPick(s)
              onClose()
            }}
            accessibilityRole="button"
            accessibilityLabel={`Insert ${s.title}`}
            style={({ pressed }) => [
              styles.snippetRow,
              { backgroundColor: pressed ? theme.accentSoft : theme.bgMain, borderColor: theme.borderSubtle }
            ]}
          >
            <Text numberOfLines={1} style={[styles.presetLabel, { color: theme.textPrimary }]}>
              {s.title}
            </Text>
            <Text numberOfLines={2} style={[styles.snippetBody, { color: theme.textMuted }]}>
              {s.body.replace(/\s+/g, ' ').trim()}
            </Text>
          </Pressable>
        ))}
      </View>
    )}
    <Pressable
      onPress={() => {
        onClose()
        onManage()
      }}
      accessibilityRole="button"
      style={[styles.secondaryBtn, { borderColor: theme.borderStrong }]}
    >
      <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
        {snippets.length === 0 ? 'Create a snippet' : 'Manage snippets'}
      </Text>
    </Pressable>
  </SheetModal>
)

const styles = StyleSheet.create({
  suggestBox: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 4 },
  suggestRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, minHeight: 48 },
  suggestAvatar: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  suggestAvatarText: { fontSize: 13, fontWeight: '700' },
  suggestTextWrap: { flex: 1 },
  suggestName: { fontSize: 14, fontWeight: '600' },
  suggestEmail: { fontSize: 12.5, marginTop: 1 },
  attWrap: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 8, gap: 4 },
  attRow: { paddingHorizontal: 16, gap: 8 },
  attChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 10,
    paddingRight: 4,
    minHeight: 36,
    borderRadius: 9,
    borderWidth: 1,
    maxWidth: 260
  },
  attName: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  attSize: { fontSize: 12 },
  attRemove: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  attTotal: { fontSize: 11.5, paddingHorizontal: 16 },
  lead: { fontSize: 13, lineHeight: 18 },
  presetList: { gap: 8 },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    minHeight: 48,
    borderRadius: 10,
    borderWidth: 1
  },
  presetLabel: { fontSize: 14.5, fontWeight: '600', flex: 1 },
  presetWhen: { fontSize: 12.5 },
  sectionLabel: { fontSize: 12, fontWeight: '700', marginTop: 4 },
  error: { fontSize: 12.5, fontWeight: '600' },
  primaryBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  textBtn: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  textBtnText: { fontSize: 14, fontWeight: '600' },
  secondaryBtn: { minHeight: 46, borderRadius: 11, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  secondaryBtnText: { fontSize: 14.5, fontWeight: '600' },
  snippetRow: { paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, gap: 3 },
  snippetBody: { fontSize: 12.5, lineHeight: 17 },
  emptyBox: { alignItems: 'center', gap: 6, paddingVertical: 14 },
  emptyTitle: { fontSize: 15, fontWeight: '700' }
})
