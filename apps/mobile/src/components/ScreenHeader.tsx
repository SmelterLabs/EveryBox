import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArrowLeft } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'

/** The bar at the top of a full screen: a way back, the screen's name, and room for one action. */
export const ScreenHeader: React.FC<{
  theme: EveryBoxThemeTokens
  title: string
  subtitle?: string
  right?: React.ReactNode
}> = ({ theme, title, subtitle, right }) => {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  return (
    <View style={[styles.bar, { paddingTop: insets.top + 4, backgroundColor: theme.bgMain, borderBottomColor: theme.borderSubtle }]}>
      <Pressable
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        accessibilityRole="button"
        accessibilityLabel="Back"
        style={styles.iconBtn}
      >
        <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
      </Pressable>
      <View style={styles.titles}>
        <Text numberOfLines={1} accessibilityRole="header" style={[styles.title, { color: theme.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={1} style={[styles.subtitle, { color: theme.textMuted }]}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingBottom: 8,
    borderBottomWidth: 1
  },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  titles: { flex: 1, minHeight: 44, justifyContent: 'center' },
  title: { fontSize: 19, fontWeight: '700' },
  subtitle: { fontSize: 12.5, marginTop: 1 }
})
