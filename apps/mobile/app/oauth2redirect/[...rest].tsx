import React from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../../src/store/useMobileStore'

/**
 * Catches incoming OAuth redirect deep links (e.g. /oauth2redirect/google)
 * while expo-auth-session finishes exchanging tokens and syncing, preventing
 * Expo Router's "Unmatched Route" flash.
 */
export default function OAuthRedirectCatcher() {
  const themeId = useMobileStore((s) => s.themeId)
  const theme = getThemeTokens(themeId)

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ActivityIndicator size="large" color={theme.accent} />
      <Text style={[styles.title, { color: theme.textPrimary }]}>Finishing sign-in…</Text>
      <Text style={[styles.sub, { color: theme.textMuted }]}>
        Syncing your inbox and calendar
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12
  },
  title: { fontSize: 17, fontWeight: '700', marginTop: 4 },
  sub: { fontSize: 13.5, textAlign: 'center' }
})
