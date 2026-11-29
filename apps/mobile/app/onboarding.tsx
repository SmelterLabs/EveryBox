import React from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { ArrowRight, Inbox, Lock, Mail, ShieldCheck, Sparkles } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../src/store/useMobileStore'

const QUICK_PROVIDERS = [
  {
    id: 'gmail-imap',
    title: 'Gmail (App Password)',
    subtitle: 'Fastest direct APK setup — IMAP/SMTP with 16-char Google App Password'
  },
  {
    id: 'gmail-oauth',
    title: 'Gmail (OAuth 2.0)',
    subtitle: 'Sign in with Google PKCE for Gmail API + two-way Google Calendar'
  },
  {
    id: 'microsoft-365',
    title: 'Microsoft 365 / Outlook.com',
    subtitle: 'Sign in with Microsoft PKCE for Graph Mail + Calendar'
  },
  {
    id: 'icloud',
    title: 'Apple iCloud Mail',
    subtitle: 'Connect with an Apple app-specific password'
  },
  {
    id: 'fastmail',
    title: 'Fastmail',
    subtitle: 'IMAP/SMTP with Fastmail app password'
  },
  {
    id: 'custom-imap',
    title: 'Other IMAP / SMTP',
    subtitle: 'Yahoo, Zoho, Network Solutions, GoDaddy, Namecheap, or custom server'
  }
]

export default function OnboardingScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const enterDemoMode = useMobileStore((s) => s.enterDemoMode)
  const theme = getThemeTokens(themeId)

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ScrollView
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
          {QUICK_PROVIDERS.map((p) => (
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
