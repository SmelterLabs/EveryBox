import React, { useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as Haptics from 'expo-haptics'
import { ArrowRight } from 'lucide-react-native'
import { findPresetByEmail, type EveryBoxThemeTokens } from '@everybox/shared'

/** The first step of adding an account: the address decides which sign-in comes next. */
export const EmailStart: React.FC<{
  theme: EveryBoxThemeTokens
  /** Google's own sign-in page, where this build has it */
  onGoogle?: () => void
}> = ({ theme, onGoogle }) => {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const ready = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())

  const next = (): void => {
    if (!ready) return
    void Haptics.selectionAsync()
    const preset = findPresetByEmail(email)
    if (preset?.provider === 'gmail' && onGoogle) {
      onGoogle()
      return
    }
    const presetId = preset?.provider === 'gmail' ? 'gmail-imap' : preset?.id ?? 'custom-imap'
    router.push({ pathname: '/add-account', params: { presetId, email: email.trim() } })
  }

  return (
    <View style={styles.wrap}>
      <TextInput
        value={email}
        onChangeText={setEmail}
        onSubmitEditing={next}
        placeholder="Your email address"
        placeholderTextColor={theme.textMuted}
        accessibilityLabel="Your email address"
        keyboardType="email-address"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="next"
        style={[styles.input, { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong, color: theme.textPrimary }]}
      />
      <Pressable
        onPress={next}
        disabled={!ready}
        accessibilityRole="button"
        accessibilityLabel="Continue"
        accessibilityState={{ disabled: !ready }}
        style={[styles.button, { backgroundColor: theme.accentBtn, opacity: ready ? 1 : 0.5 }]}
      >
        <Text style={[styles.buttonText, { color: theme.onPrimary }]}>Continue</Text>
        <ArrowRight size={16} color={theme.onPrimary} />
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 10 },
  input: { height: 50, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, fontSize: 15 },
  button: { height: 50, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  buttonText: { fontSize: 15, fontWeight: '700' }
})
