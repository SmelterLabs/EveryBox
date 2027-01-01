import React, { useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { ArrowRight, Inbox, Lock, Mail, ShieldCheck, Sparkles } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { EmailStart } from '../src/components/EmailStart'
import { useMobileStore } from '../src/store/useMobileStore'
import { DEFAULT_GOOGLE_ANDROID_CLIENT_ID } from '../src/sync/oauthClients'

const QUICK_PROVIDERS = [
  {
    id: 'gmail-oauth',
    title: 'Gmail & Google Calendar',
    subtitle: '1-tap Sign in with Google — syncs your inbox and calendar'
  },
  {
    id: 'microsoft-365',
    title: 'Outlook & Microsoft 365',
    subtitle: 'Work or personal Microsoft email & calendar'
  },
  {
    id: 'icloud',
    title: 'Apple iCloud Mail',
    subtitle: 'Sign in with an Apple app-specific password'
  },
  {
    id: 'fastmail',
    title: 'Fastmail',
    subtitle: 'Sign in with a Fastmail app password'
  },
  {
    id: 'gmail-imap',
    title: 'Gmail (App Password)',
    subtitle: 'Alternative Gmail login using a 16-letter Google App Password'
  },
  {
    id: 'custom-imap',
    title: 'Other Email Provider',
    subtitle: 'Yahoo, Zoho, Network Solutions, GoDaddy, Namecheap, or custom email'
  }
]

export default function OnboardingScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const enterDemoMode = useMobileStore((s) => s.enterDemoMode)
  const connectOAuthAccount = useMobileStore((s) => s.connectOAuthAccount)
  const theme = getThemeTokens(themeId)

  const [googleLoading, setGoogleLoading] = useState(false)
  const [googleError, setGoogleError] = useState<string | null>(null)

  const hasBuiltInGoogle = DEFAULT_GOOGLE_ANDROID_CLIENT_ID.length > 0

  const handleOneTapGoogle = async () => {
    if (googleLoading) return
    setGoogleError(null)
    setGoogleLoading(true)
    try {
      await connectOAuthAccount({
        provider: 'gmail',
        clientId: DEFAULT_GOOGLE_ANDROID_CLIENT_ID,
        color: '#3B82F6',
        icon: 'home'
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setGoogleError(err instanceof Error ? err.message : String(err))
    } finally {
      setGoogleLoading(false)
    }
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.scroll,
          {
            paddingTop: insets.top + 28,
            paddingBottom: insets.bottom + 28
          }
        ]}
      >
        {/* Hero */}
        <View style={styles.hero}>
          <View style={[styles.logoBox, { backgroundColor: theme.accentSoft }]}>
            <Inbox size={32} color={theme.accentText} strokeWidth={2.2} />
          </View>
          <Text style={[styles.title, { color: theme.textPrimary }]}>Welcome to EveryBox</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            Every inbox and calendar in one calm place — with multi-account focus toggles and private AI.
          </Text>
        </View>

        {/* Privacy Highlights */}
        <View
          style={[
            styles.trustCard,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.trustRow}>
            <ShieldCheck size={16} color={theme.success} />
            <Text style={[styles.trustText, { color: theme.textSecondary }]}>
              Credentials encrypted in hardware Android Keystore
            </Text>
          </View>
          <View style={styles.trustRow}>
            <Lock size={16} color={theme.accentText} />
            <Text style={[styles.trustText, { color: theme.textSecondary }]}>
              Direct to your mail servers — zero EveryBox cloud proxy
            </Text>
          </View>
          <View style={styles.trustRow}>
            <Sparkles size={16} color={theme.amber} />
            <Text style={[styles.trustText, { color: theme.textSecondary }]}>
              AI is off by default — bring local Ollama or your own API key anytime
            </Text>
          </View>
        </View>

        {/* Connect First Account */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.textPrimary }]}>
            Connect your first account
          </Text>

          <EmailStart theme={theme} onGoogle={hasBuiltInGoogle ? () => void handleOneTapGoogle() : undefined} />
          <Text style={[styles.providerSub, { color: theme.textMuted }]}>Or choose your mail service:</Text>

          {hasBuiltInGoogle && (
            <Pressable
              disabled={googleLoading}
              onPress={() => void handleOneTapGoogle()}
              style={[
                styles.providerCard,
                {
                  backgroundColor: theme.accentBtn,
                  borderColor: theme.accentBtn,
                  justifyContent: 'center',
                  paddingVertical: 15,
                  opacity: googleLoading ? 0.7 : 1
                }
              ]}
            >
              {googleLoading ? (
                <ActivityIndicator color={theme.onPrimary} />
              ) : (
                <Text style={[styles.providerTitle, { color: theme.onPrimary, fontSize: 15.5 }]}>
                  Continue with Google (Gmail + Calendar)
                </Text>
              )}
            </Pressable>
          )}

          {googleError && (
            <View style={{ padding: 10, borderRadius: 10, backgroundColor: theme.dangerSoft }}>
              <Text style={{ color: theme.danger, fontSize: 12.5, fontWeight: '600' }}>
                {googleError}
              </Text>
            </View>
          )}

          {QUICK_PROVIDERS.filter((p) => !(hasBuiltInGoogle && p.id === 'gmail-oauth')).map((p) => (
            <Pressable
              key={p.id}
              onPress={() => {
                void Haptics.selectionAsync()
                router.push({ pathname: '/add-account', params: { presetId: p.id } })
              }}
              style={[
                styles.providerCard,
                { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
              ]}
            >
              <View style={[styles.providerIcon, { backgroundColor: theme.bgMain }]}>
                <Mail size={18} color={theme.accentText} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.providerTitle, { color: theme.textPrimary }]}>{p.title}</Text>
                <Text style={[styles.providerSub, { color: theme.textMuted }]}>{p.subtitle}</Text>
              </View>
              <ArrowRight size={17} color={theme.textMuted} />
            </Pressable>
          ))}

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              router.push('/pair-desktop')
            }}
            style={[
              styles.providerCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
            ]}
          >
            <View style={[styles.providerIcon, { backgroundColor: theme.bgMain }]}>
              <Mail size={18} color={theme.accentText} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.providerTitle, { color: theme.accentText }]}>
                Pair with EveryBox Desktop (Secondary)
              </Text>
              <Text style={[styles.providerSub, { color: theme.textMuted }]}>
                Best for Classic Outlook or IT-restricted accounts. Requires Desktop open on your PC — syncs on Wi-Fi (or anywhere with a VPN like Tailscale).
              </Text>
            </View>
            <ArrowRight size={17} color={theme.accentText} />
          </Pressable>
        </View>

        {/* Optional Demo Preview */}
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            enterDemoMode()
            router.replace('/(tabs)')
          }}
          style={styles.demoBtn}
        >
          <Text style={[styles.demoBtnText, { color: theme.textMuted }]}>
            Or preview with sample demo inbox
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { paddingHorizontal: 20, gap: 22 },
  hero: { alignItems: 'center', gap: 10 },
  logoBox: {
    width: 64,
    height: 64,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4
  },
  title: { fontSize: 26, fontWeight: '800', letterSpacing: -0.5, textAlign: 'center' },
  subtitle: { fontSize: 14.5, lineHeight: 21, textAlign: 'center', maxWidth: 320 },
  trustCard: { padding: 14, borderRadius: 14, borderWidth: 1, gap: 10 },
  trustRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  trustText: { fontSize: 13, flex: 1, lineHeight: 18 },
  section: { gap: 10 },
  sectionLabel: { fontSize: 15, fontWeight: '700', marginBottom: 2 },
  providerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1
  },
  providerIcon: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  providerTitle: { fontSize: 14.5, fontWeight: '700' },
  providerSub: { fontSize: 12, marginTop: 2, lineHeight: 16 },
  demoBtn: { alignItems: 'center', paddingVertical: 12 },
  demoBtnText: { fontSize: 13.5, fontWeight: '600', textDecorationLine: 'underline' }
})
