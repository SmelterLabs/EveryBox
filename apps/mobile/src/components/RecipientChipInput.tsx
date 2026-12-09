import React from 'react'
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputKeyPressEvent
} from 'react-native'
import * as Haptics from 'expo-haptics'
import { AlertCircle, ChevronDown, ChevronUp, X } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'
import { isValidSingleEmail } from '../sync/mimeMessage'
import { dedupeRecipients, parseRecipientTokens } from '../compose/composerUtils'

interface RecipientChipInputProps {
  label: string
  recipients: string[]
  inputValue: string
  onChangeRecipients: (next: string[]) => void
  onChangeInputValue: (next: string) => void
  theme: EveryBoxThemeTokens
  placeholder?: string
  inputRef?: React.RefObject<React.ComponentRef<typeof TextInput> | null>
  errorText?: string
  showCcToggle?: boolean
  ccExpanded?: boolean
  onToggleCc?: () => void
}

export function RecipientChipInput({
  label,
  recipients,
  inputValue,
  onChangeRecipients,
  onChangeInputValue,
  theme,
  placeholder = 'Add email…',
  inputRef,
  errorText,
  showCcToggle = false,
  ccExpanded = false,
  onToggleCc
}: RecipientChipInputProps) {
  const commitText = (raw: string) => {
    const tokens = parseRecipientTokens(raw)
    if (tokens.length === 0) {
      onChangeInputValue('')
      return
    }
    const next = dedupeRecipients([...recipients, ...tokens])
    onChangeRecipients(next)
    onChangeInputValue('')
  }

  const handleChangeText = (text: string) => {
    if (/[,;\s]$/.test(text)) {
      const trimmed = text.trim()
      if (trimmed.length > 0) {
        commitText(text)
      } else {
        onChangeInputValue('')
      }
      return
    }
    if (/[,;\n]/.test(text)) {
      commitText(text)
      return
    }
    onChangeInputValue(text)
  }

  const handleKeyPress = (e: TextInputKeyPressEvent) => {
    if (e.nativeEvent.key === 'Backspace' && inputValue.length === 0 && recipients.length > 0) {
      onChangeRecipients(recipients.slice(0, -1))
    }
  }

  const handleRemove = (index: number) => {
    void Haptics.selectionAsync()
    onChangeRecipients(recipients.filter((_, i) => i !== index))
  }

  return (
    <View
      style={[
        styles.rowWrap,
        { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
      ]}
    >
      <View style={styles.rowMain}>
        <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>{label}</Text>
        <View style={styles.chipsWrap}>
          {recipients.map((addr, idx) => {
            const valid = isValidSingleEmail(addr)
            return (
              <View
                key={`${addr.toLowerCase()}-${idx}`}
                style={[
                  styles.chip,
                  valid
                    ? {
                        backgroundColor: theme.bgMain,
                        borderColor: theme.borderStrong
                      }
                    : {
                        backgroundColor: theme.dangerSoft,
                        borderColor: theme.danger
                      }
                ]}
              >
                {!valid && (
                  <AlertCircle
                    size={15}
                    color={theme.danger}
                    strokeWidth={2.2}
                    accessibilityLabel="Invalid email address"
                  />
                )}
                <Text
                  numberOfLines={1}
                  style={[
                    styles.chipText,
                    { color: valid ? theme.textPrimary : theme.danger }
                  ]}
                >
                  {addr}
                </Text>
                <Pressable
                  onPress={() => handleRemove(idx)}
                  hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${addr}`}
                  style={styles.chipRemoveBtn}
                >
                  <X
                    size={14}
                    color={valid ? theme.textSecondary : theme.danger}
                    strokeWidth={2.3}
                  />
                </Pressable>
              </View>
            )
          })}
          <TextInput
            ref={inputRef}
            value={inputValue}
            onChangeText={handleChangeText}
            onKeyPress={handleKeyPress}
            onSubmitEditing={() => commitText(inputValue)}
            onBlur={() => {
              if (inputValue.trim().length > 0) commitText(inputValue)
            }}
            placeholder={recipients.length === 0 ? placeholder : ''}
            placeholderTextColor={theme.textMuted}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            blurOnSubmit={false}
            accessibilityLabel={`${label} recipients`}
            style={[styles.inlineInput, { color: theme.textPrimary }]}
          />
        </View>
        {showCcToggle && onToggleCc && (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              onToggleCc()
            }}
            accessibilityRole="button"
            accessibilityLabel={ccExpanded ? 'Hide Cc and Bcc' : 'Show Cc and Bcc'}
            style={styles.toggleBtn}
          >
            {ccExpanded ? (
              <ChevronUp size={18} color={theme.textSecondary} />
            ) : (
              <ChevronDown size={18} color={theme.textSecondary} />
            )}
          </Pressable>
        )}
      </View>

      {Boolean(errorText) && (
        <Text
          accessibilityRole="alert"
          style={[styles.errorText, { color: theme.danger }]}
        >
          {errorText}
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  rowWrap: {
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
    borderBottomWidth: 1
  },
  rowMain: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    minHeight: 40,
    gap: 8
  },
  fieldLabel: {
    width: 44,
    fontSize: 13,
    fontWeight: '600',
    paddingTop: 10
  },
  chipsWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 5,
    maxWidth: '100%'
  },
  chipText: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1
  },
  chipRemoveBtn: {
    width: 22,
    height: 22,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  inlineInput: {
    minWidth: 110,
    flexGrow: 1,
    fontSize: 14.5,
    paddingVertical: 6,
    paddingHorizontal: 2
  },
  toggleBtn: {
    width: 48,
    height: 48,
    marginVertical: -4,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  errorText: {
    paddingLeft: 52,
    paddingRight: 8,
    paddingTop: 2,
    paddingBottom: 4,
    fontSize: 12.5,
    fontWeight: '600'
  }
})
