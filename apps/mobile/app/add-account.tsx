import React, { useMemo, useState } from 'react'
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Lock,
  ShieldCheck
} from 'lucide-react-native'
import {
  COLOR_SWATCHES,
  findPresetByEmail,
  findPresetById,
  getThemeTokens,
  type AccountIconId
} from '@everybox/shared'
import { useMobileStore } from '../src/store/useMobileStore'
import {
  DEFAULT_GOOGLE_ANDROID_CLIENT_ID,
  oauthRedirectUri
} from '../src/sync/oauthClients'
import { AccountBadge } from '../src/components/AccountBadge'

const ACCOUNT_ICONS: AccountIconId[] = [
  'home',
  'briefcase',
  'rocket',
  'building',
  'globe',
  'star',
  'shield',
  'user'
]

export default function AddAccountScreen() {
  const { presetId } = useLocalSearchParams<{ presetId?: string }>()
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const connectImapAccount = useMobileStore((s) => s.connectImapAccount)
  const connectOAuthAccount = useMobileStore((s) => s.connectOAuthAccount)
  const showToast = useMobileStore((s) => s.showToast)
  const theme = getThemeTokens(themeId)

  const initialPreset = useMemo(
    () => (presetId ? findPresetById(presetId) : findPresetById('gmail-imap')),
    [presetId]
  )
  const isOAuthPreset =
    initialPreset?.provider === 'gmail' || initialPreset?.provider === 'microsoft'

  const [oauthClientId, setOauthClientId] = useState(
    initialPreset?.provider === 'gmail' ? DEFAULT_GOOGLE_ANDROID_CLIENT_ID : ''
  )
  const redirectUri = oauthRedirectUri(initialPreset?.provider === 'gmail' ? 'gmail' : 'microsoft', oauthClientId)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [username, setUsername] = useState('')
  const [imapHost, setImapHost] = useState(initialPreset?.imapHost ?? '')
  const [imapPort, setImapPort] = useState(String(initialPreset?.imapPort ?? 993))
  const [imapSecure, setImapSecure] = useState(initialPreset?.imapSecure ?? true)
  const [smtpHost, setSmtpHost] = useState(initialPreset?.smtpHost ?? '')
  const [smtpPort, setSmtpPort] = useState(String(initialPreset?.smtpPort ?? 465))
  const [smtpSecure, setSmtpSecure] = useState(initialPreset?.smtpSecure ?? true)
  const [color, setColor] = useState(COLOR_SWATCHES[0])
  const [icon, setIcon] = useState<AccountIconId>('home')
  const [showAdvanced, setShowAdvanced] = useState(!initialPreset?.imapHost)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [activePreset, setActivePreset] = useState(initialPreset)

  const handleEmailChange = (val: string) => {
    setEmail(val)
    const detected = findPresetByEmail(val)
    if (detected && detected.imapHost && !presetId) {
      setActivePreset(detected)
      setImapHost(detected.imapHost)
      setImapPort(String(detected.imapPort ?? 993))
      setImapSecure(detected.imapSecure ?? true)
      if (detected.smtpHost) setSmtpHost(detected.smtpHost)
      setSmtpPort(String(detected.smtpPort ?? 465))
      setSmtpSecure(detected.smtpSecure ?? true)
    }
  }

  const handleOAuthConnect = async () => {
    setErrorMsg(null)
    if (!oauthClientId.trim()) {
      setErrorMsg(
        initialPreset?.provider === 'gmail'
          ? 'Enter your Google OAuth Android Client ID.'
          : 'Enter your Microsoft Entra Application (Client) ID.'
      )
      return
    }
    setSubmitting(true)
    try {
      await connectOAuthAccount({
        provider: initialPreset?.provider === 'microsoft' ? 'microsoft' : 'gmail',
        clientId: oauthClientId.trim(),
        name: name.trim() || undefined,
        color,
        icon
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleConnect = async () => {
    setErrorMsg(null)
    if (!email.trim() || !email.includes('@')) {
      setErrorMsg('Enter a valid email address.')
      return
    }
    if (!password) {
      setErrorMsg('Enter your password or app password.')
      return
    }
    if (!imapHost.trim() || !smtpHost.trim()) {
      setShowAdvanced(true)
      setErrorMsg('Enter both IMAP and SMTP server hostnames.')
      return
    }

    setSubmitting(true)
    try {
      const cleanPassword =
        activePreset?.authMode === 'app-password'
          ? password.replace(/\s+/g, '')
          : password
      await connectImapAccount({
        name: name.trim() || email.trim().split('@')[0],
        email: email.trim(),
        username: username.trim() || undefined,
        password: cleanPassword,
        color,
        icon,
        imapHost: imapHost.trim(),
        imapPort: Number.parseInt(imapPort, 10) || 993,
        imapSecure,
        smtpHost: smtpHost.trim(),
        smtpPort: Number.parseInt(smtpPort, 10) || 465,
        smtpSecure
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bgMain }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 4,
            backgroundColor: theme.bgMain,
            borderBottomColor: theme.borderSubtle
          }
        ]}
      >
        <Pressable
          onPress={() => router.back()}
          accessibilityLabel="Back"
          style={styles.iconBtn}
        >
          <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
        </Pressable>
        <Text style={[styles.title, { color: theme.textPrimary }]}>
          {activePreset?.name ?? 'Add Email Account'}
        </Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 36 }]}
        keyboardShouldPersistTaps="handled"
      >
        {activePreset?.setupHint && (
          <View
            style={[
              styles.hintCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <View style={styles.hintHeader}>
              <ShieldCheck size={16} color={theme.success} />
              <Text style={[styles.hintTitle, { color: theme.textPrimary }]}>
                {activePreset.id === 'gmail-imap'
                  ? 'How to connect Gmail (30 seconds)'
                  : 'Encrypted on your device'}
              </Text>
            </View>
            <Text style={[styles.hintBody, { color: theme.textSecondary }]}>
              {activePreset.setupHint}
            </Text>
            {activePreset.helpUrl && (
              <Pressable
                onPress={() => void Linking.openURL(activePreset.helpUrl!)}
                style={[
                  styles.helpLink,
                  {
                    backgroundColor: theme.accentSoft,
                    alignSelf: 'flex-start',
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 10
                  }
                ]}
              >
                <Text style={[styles.helpLinkText, { color: theme.accentText }]}>
                  {activePreset.id === 'gmail-imap'
                    ? 'Create a Google App Password'
                    : 'Open provider security settings'}
                </Text>
                <ExternalLink size={13} color={theme.accentText} />
              </Pressable>
            )}
          </View>
        )}

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Account Label</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="e.g. Personal, Work, Studio"
            placeholderTextColor={theme.textMuted}
            style={[
              styles.input,
              {
                backgroundColor: theme.bgElevated,
                borderColor: theme.borderStrong,
                color: theme.textPrimary
              }
            ]}
          />
        </View>

        {isOAuthPreset ? (
          <>
            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.textSecondary }]}>
                {initialPreset?.provider === 'gmail'
                  ? 'Google Cloud Client ID (Beta)'
                  : 'Microsoft App (Client) ID (Beta)'}
              </Text>
              <TextInput
                value={oauthClientId}
                onChangeText={setOauthClientId}
                placeholder={
                  initialPreset?.provider === 'gmail'
                    ? 'xxxx.apps.googleusercontent.com'
                    : 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
                }
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.bgElevated,
                    borderColor: theme.borderStrong,
                    color: theme.textPrimary
                  }
                ]}
              />
            </View>

            <Pressable
              disabled={!redirectUri}
              onPress={async () => {
                if (!redirectUri) return
                await Clipboard.setStringAsync(redirectUri)
                void Haptics.selectionAsync()
                showToast('Copied redirect URI', undefined, 2000)
              }}
              style={[
                styles.hintCard,
                { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
              ]}
            >
              <View style={styles.hintHeader}>
                <Copy size={14} color={theme.accentText} />
                <Text style={[styles.hintTitle, { color: theme.accentText }]}>
                  {redirectUri ? 'Redirect URI (tap to copy)' : 'Redirect URI'}
                </Text>
              </View>
              <Text style={[styles.hintBody, { color: theme.textSecondary, fontFamily: 'monospace' }]}>
                {redirectUri ?? 'Enter the client ID above to see the address.'}
              </Text>
            </Pressable>
          </>
        ) : (
          <>
            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.textSecondary }]}>Email Address</Text>
              <TextInput
                value={email}
                onChangeText={handleEmailChange}
                placeholder="you@example.com"
                placeholderTextColor={theme.textMuted}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.bgElevated,
                    borderColor: theme.borderStrong,
                    color: theme.textPrimary
                  }
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.textSecondary }]}>
                {activePreset?.authMode === 'app-password' ? 'App Password' : 'Password'}
              </Text>
              <View
                style={[
                  styles.passwordWrap,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
                ]}
              >
                <Lock size={16} color={theme.textMuted} />
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder={
                    activePreset?.authMode === 'app-password'
                      ? '16-character app password'
                      : 'Account password'
                  }
                  placeholderTextColor={theme.textMuted}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.passwordInput, { color: theme.textPrimary }]}
                />
              </View>
            </View>
          </>
        )}

        {/* Color & Icon Picker */}
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Account Color &amp; Icon</Text>
          <View style={styles.swatchRow}>
            {COLOR_SWATCHES.map((c) => (
              <Pressable
                key={c}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setColor(c)
                }}
                style={[
                  styles.colorDot,
                  {
                    backgroundColor: c,
                    borderColor: color === c ? theme.textPrimary : 'transparent',
                    borderWidth: color === c ? 2.5 : 0
                  }
                ]}
              />
            ))}
          </View>
          <View style={styles.swatchRow}>
            {ACCOUNT_ICONS.map((ic) => {
              const selected = icon === ic
              return (
                <Pressable
                  key={ic}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setIcon(ic)
                  }}
                  style={[
                    styles.iconChoice,
                    {
                      backgroundColor: selected ? theme.bgSelected : theme.bgElevated,
                      borderColor: selected ? color : theme.borderSubtle
                    }
                  ]}
                >
                  <AccountBadge icon={ic} color={color} size="sm" />
                </Pressable>
              )
            })}
          </View>
        </View>

        {/* Advanced Server Settings (IMAP/SMTP only) */}
        {!isOAuthPreset && (
          <Pressable
            onPress={() => setShowAdvanced((v) => !v)}
            style={[
              styles.advToggle,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            {showAdvanced ? (
              <ChevronDown size={16} color={theme.textSecondary} />
            ) : (
              <ChevronRight size={16} color={theme.textSecondary} />
            )}
            <Text style={[styles.advToggleText, { color: theme.textPrimary }]}>
              Advanced Server Settings
            </Text>
          </Pressable>
        )}

        {!isOAuthPreset && showAdvanced && (
          <View
            style={[
              styles.advCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              Username (optional if same as email)
            </Text>
            <TextInput
              value={username}
              onChangeText={setUsername}
              placeholder={email || 'username'}
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                {
                  backgroundColor: theme.bgMain,
                  borderColor: theme.borderStrong,
                  color: theme.textPrimary
                }
              ]}
            />

            <View style={styles.row2}>
              <View style={{ flex: 2 }}>
                <Text style={[styles.label, { color: theme.textSecondary }]}>IMAP Host</Text>
                <TextInput
                  value={imapHost}
                  onChangeText={setImapHost}
                  placeholder="imap.example.com"
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.bgMain,
                      borderColor: theme.borderStrong,
                      color: theme.textPrimary
                    }
                  ]}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.label, { color: theme.textSecondary }]}>Port</Text>
                <TextInput
                  value={imapPort}
                  onChangeText={setImapPort}
                  keyboardType="number-pad"
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.bgMain,
                      borderColor: theme.borderStrong,
                      color: theme.textPrimary
                    }
                  ]}
                />
              </View>
            </View>

            <View style={styles.switchRow}>
              <Text style={[styles.switchLabel, { color: theme.textSecondary }]}>
                IMAP SSL/TLS (off = STARTTLS)
              </Text>
              <Switch
                value={imapSecure}
                onValueChange={setImapSecure}
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>

            <View style={styles.row2}>
              <View style={{ flex: 2 }}>
                <Text style={[styles.label, { color: theme.textSecondary }]}>SMTP Host</Text>
                <TextInput
                  value={smtpHost}
                  onChangeText={setSmtpHost}
                  placeholder="smtp.example.com"
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.bgMain,
                      borderColor: theme.borderStrong,
                      color: theme.textPrimary
                    }
                  ]}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.label, { color: theme.textSecondary }]}>Port</Text>
                <TextInput
                  value={smtpPort}
                  onChangeText={setSmtpPort}
                  keyboardType="number-pad"
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.bgMain,
                      borderColor: theme.borderStrong,
                      color: theme.textPrimary
                    }
                  ]}
                />
              </View>
            </View>

            <View style={styles.switchRow}>
              <Text style={[styles.switchLabel, { color: theme.textSecondary }]}>
                SMTP SSL/TLS (off = STARTTLS 587)
              </Text>
              <Switch
                value={smtpSecure}
                onValueChange={setSmtpSecure}
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>
          </View>
        )}

        {errorMsg && (
          <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}>
            <Text style={[styles.errorText, { color: theme.danger }]}>{errorMsg}</Text>
          </View>
        )}

        <Pressable
          disabled={submitting}
          onPress={() => void (isOAuthPreset ? handleOAuthConnect() : handleConnect())}
          style={[
            styles.submitBtn,
            {
              backgroundColor: theme.accentBtn,
              opacity: submitting ? 0.65 : 1
            }
          ]}
        >
          {submitting ? (
            <ActivityIndicator color={theme.onPrimary} />
          ) : (
            <Text style={[styles.submitText, { color: theme.onPrimary }]}>
              {isOAuthPreset
                ? initialPreset?.provider === 'gmail'
                  ? 'Sign in with Google'
                  : 'Sign in with Microsoft'
                : 'Test & Connect Account'}
            </Text>
          )}
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingBottom: 6,
    borderBottomWidth: 1
  },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  title: { fontSize: 18, fontWeight: '700', flex: 1 },
  scroll: { padding: 16, gap: 16 },
  hintCard: { padding: 14, borderRadius: 12, borderWidth: 1, gap: 6 },
  hintHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hintTitle: { fontSize: 13.5, fontWeight: '700' },
  hintBody: { fontSize: 12.5, lineHeight: 18 },
  helpLink: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 4 },
  helpLinkText: { fontSize: 12.5, fontWeight: '700' },
  fieldGroup: { gap: 6 },
  label: { fontSize: 12.5, fontWeight: '600' },
  input: {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 14.5
  },
  passwordWrap: {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  passwordInput: { flex: 1, fontSize: 14.5 },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
  colorDot: { width: 30, height: 30, borderRadius: 999 },
  iconChoice: {
    width: 40,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  advToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1
  },
  advToggleText: { fontSize: 13.5, fontWeight: '600' },
  advCard: { padding: 14, borderRadius: 12, borderWidth: 1, gap: 10 },
  row2: { flexDirection: 'row', gap: 10 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  switchLabel: { fontSize: 13 },
  errorBox: { padding: 12, borderRadius: 10 },
  errorText: { fontSize: 13, fontWeight: '600', lineHeight: 18 },
  submitBtn: {
    height: 50,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4
  },
  submitText: { fontSize: 15, fontWeight: '700' }
})
