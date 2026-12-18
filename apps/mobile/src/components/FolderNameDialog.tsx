import React, { useEffect, useState } from 'react'
import { KeyboardAvoidingView, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'

/** Asks for a folder name, for a new folder or a rename. Android has no built-in text prompt. */
export const FolderNameDialog: React.FC<{
  visible: boolean
  themeId: ThemeId
  title: string
  /** Where the folder goes or what is being renamed, in one line. */
  detail?: string
  initialValue?: string
  confirmLabel: string
  onCancel: () => void
  onSubmit: (name: string) => void
}> = ({ visible, themeId, title, detail, initialValue = '', confirmLabel, onCancel, onSubmit }) => {
  const theme = getThemeTokens(themeId)
  const [value, setValue] = useState(initialValue)

  useEffect(() => {
    if (visible) setValue(initialValue)
  }, [visible, initialValue])

  const trimmed = value.trim()
  const canSubmit = trimmed.length > 0 && trimmed !== initialValue.trim()
  const submit = (): void => {
    if (canSubmit) onSubmit(trimmed)
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel} statusBarTranslucent>
      <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
        {/* Tap outside to dismiss; the Cancel button is the labelled way out for a screen reader */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onCancel} importantForAccessibility="no" />
        <View style={[styles.card, { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }]}>
          <Text style={[styles.title, { color: theme.textPrimary }]}>{title}</Text>
          {detail ? <Text style={[styles.detail, { color: theme.textMuted }]}>{detail}</Text> : null}
          <TextInput
            value={value}
            onChangeText={setValue}
            autoFocus
            maxLength={120}
            placeholder="Folder name"
            placeholderTextColor={theme.textMuted}
            returnKeyType="done"
            onSubmitEditing={submit}
            accessibilityLabel="Folder name"
            style={[
              styles.input,
              { color: theme.textPrimary, backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
            ]}
          />
          <View style={styles.actions}>
            <Pressable onPress={onCancel} accessibilityRole="button" style={styles.btn}>
              <Text style={[styles.btnText, { color: theme.textSecondary }]}>Cancel</Text>
            </Pressable>
            <Pressable
              onPress={submit}
              disabled={!canSubmit}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit }}
              style={[styles.btn, { backgroundColor: theme.accentBtn, opacity: canSubmit ? 1 : 0.45 }]}
            >
              <Text style={[styles.btnText, { color: theme.onPrimary }]}>{confirmLabel}</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24
  },
  card: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 18,
    borderWidth: 1,
    padding: 18
  },
  title: {
    fontSize: 17,
    fontWeight: '700'
  },
  detail: {
    fontSize: 13,
    marginTop: 4
  },
  input: {
    marginTop: 14,
    height: 48,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 15
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 16
  },
  btn: {
    minHeight: 44,
    minWidth: 84,
    paddingHorizontal: 16,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  btnText: {
    fontSize: 14,
    fontWeight: '700'
  }
})
