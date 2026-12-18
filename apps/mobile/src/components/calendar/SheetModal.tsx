import React from 'react'
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { X } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'
import { useLayoutMode } from '../useLayoutMode'

/**
 * A titled panel over the screen: a sheet rising from the bottom on a phone, a centred card on a
 * wider window. Its content scrolls, so it stays usable with the keyboard up or in landscape.
 */
export const SheetModal: React.FC<{
  visible: boolean
  title: string
  theme: EveryBoxThemeTokens
  accentColor?: string
  onClose: () => void
  children: React.ReactNode
}> = ({ visible, title, theme, accentColor, onClose, children }) => {
  const insets = useSafeAreaInsets()
  const { mode, height } = useLayoutMode()
  const centred = mode !== 'compact'

  return (
    <Modal visible={visible} transparent animationType={centred ? 'fade' : 'slide'} onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView
        behavior="padding"
        style={[
          styles.backdrop,
          centred ? styles.backdropCentred : styles.backdropBottom,
          // A centred card stays clear of the status bar and the system navigation or task bar
          centred && { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }
        ]}
      >
        {/* Tap outside to dismiss; the close button is the labelled way out for a screen reader */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} importantForAccessibility="no" />
        <View
          style={[
            centred ? styles.card : styles.sheet,
            {
              backgroundColor: theme.bgElevated,
              borderTopColor: accentColor || theme.accent,
              borderColor: theme.borderStrong,
              maxHeight: Math.max(320, height - insets.top - 24 - (centred ? insets.bottom + 24 : 0)),
              paddingBottom: centred ? 18 : Math.max(18, insets.bottom + 12)
            }
          ]}
        >
          <View style={styles.header}>
            <Text numberOfLines={2} accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
              {title}
            </Text>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" style={styles.closeBtn}>
              <X size={20} color={theme.textSecondary} />
            </Pressable>
          </View>
          <ScrollView
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.content}
          >
            {children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  backdropBottom: { justifyContent: 'flex-end' },
  backdropCentred: { justifyContent: 'center', alignItems: 'center', padding: 24 },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 3,
    paddingHorizontal: 20,
    paddingTop: 10
  },
  card: {
    width: '100%',
    maxWidth: 560,
    borderRadius: 20,
    borderWidth: 1,
    borderTopWidth: 3,
    paddingHorizontal: 22,
    paddingTop: 12
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { flex: 1, fontSize: 18, fontWeight: '700' },
  closeBtn: { width: 48, height: 48, borderRadius: 999, alignItems: 'center', justifyContent: 'center', marginRight: -12 },
  content: { gap: 12, paddingBottom: 4 }
})
