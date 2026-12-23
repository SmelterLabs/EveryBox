import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import Constants from 'expo-constants'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { ArrowLeft, Check, Laptop, ShieldCheck } from 'lucide-react-native'
import { getThemeTokens, type AccountIconId } from '@everybox/shared'
import { buildPairingLink, parsePairingLink } from '@everybox/shared/companion'
import {
  pairWithDesktopBridge,
  planCompanionAccounts,
  type CompanionAccountChoice,
  type CompanionCredentials
} from '../src/sync/companionClient'
import { useMobileStore } from '../src/store/useMobileStore'
import { AccountBadge } from '../src/components/AccountBadge'
import { listAccounts, openMobileDb, type StoredAccount } from '../src/db/mobileDatabase'

export default function PairDesktopScreen() {
  const params = useLocalSearchParams<{ u?: string; s?: string }>()
  const link = typeof params.u === 'string' && typeof params.s === 'string' ? buildPairingLink(params.u.split(','), params.s) : ''
  // A code scanned while the screen is open starts it over
  return <PairDesktop key={link} link={link} />
}

function PairDesktop({ link }: { link: string }) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const storeAccounts = useMobileStore((s) => s.accounts)
  const connectCompanionAccounts = useMobileStore((s) => s.connectCompanionAccounts)
  const theme = getThemeTokens(themeId)

  const loadExistingAccounts = useCallback(async (): Promise<StoredAccount[]> => {
    try {
      await openMobileDb()
      return listAccounts()
    } catch {
      return storeAccounts
    }
  }, [storeAccounts])

  // A pairing link or QR code only fills in the screen: nothing is contacted until Pair is pressed
  const [pairingLink, setPairingLink] = useState(link)
  const parsedLink = useMemo(() => (pairingLink.trim() ? parsePairingLink(pairingLink) : null), [pairingLink])
  const [pairing, setPairing] = useState(false)
  // The pairing under way, if any. Leaving the screen ends it, and the question on the computer with it.
  const underWay = useRef<AbortController | null>(null)
  useEffect(() => () => underWay.current?.abort(), [])
  const [code, setCode] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [pairedData, setPairedData] = useState<{
    baseUrl: string
    credentials: CompanionCredentials
    hostName: string
    choices: CompanionAccountChoice[]
  } | null>(null)
  // Keyed by email: one row per account
  const [selectedEmails, setSelectedEmails] = useState<Record<string, boolean>>({})

  const handlePair = async () => {
    // A second tap can arrive before the button is drawn as busy
    if (underWay.current) return
    setErrorMsg(null)
    if (!parsedLink) {
      setErrorMsg('Paste the pairing link shown in EveryBox Desktop Settings › Phone Sync, or scan its QR code.')
      return
    }
    if (!parsedLink.ok) {
      setErrorMsg(parsedLink.error)
      return
    }
    const { signal } = (underWay.current = new AbortController())
    setPairing(true)
    try {
      const platformConsts = Platform.constants as { Brand?: string; Model?: string } | undefined
      const fallbackModel = [platformConsts?.Brand, platformConsts?.Model].filter(Boolean).join(' ').trim()
      const deviceName =
        Constants.deviceName?.trim() ||
        fallbackModel ||
        (Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android Phone' : 'Mobile Device')
      const existingList = await loadExistingAccounts()
      const res = await pairWithDesktopBridge({ ...parsedLink, deviceName }, existingList, setCode, signal)
      const choices = await planCompanionAccounts(
        res.accounts,
        res.credentials.desktopId,
        existingList,
        res.provenAccountIds
      )
      setPairedData({ baseUrl: res.baseUrl, credentials: res.credentials, hostName: res.hostName, choices })
      // Select new Desktop accounts and already-paired accounts from this Desktop so re-pairing refreshes LAN IPs/keys.
      // An account whose computer could not be recognized is left for the person to choose
      const defaults: Record<string, boolean> = {}
      for (const choice of choices) {
        defaults[choice.account.email.trim().toLowerCase()] =
          choice.state === 'new' || choice.state === 'refresh'
      }
      setSelectedEmails(defaults)
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    } catch (err) {
      if (signal.aborted) return
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      underWay.current = null
      setCode(null)
      setPairing(false)
    }
  }

  const handleFinishConnect = async () => {
    if (!pairedData || underWay.current) return
    const chosen = pairedData.choices
      .filter((c) => c.state !== 'direct' && c.state !== 'other-desktop' && selectedEmails[c.account.email.trim().toLowerCase()])
      .map((c) => c.account)
    if (chosen.length === 0) {
      setErrorMsg('Select at least one account to sync from your Desktop.')
      return
    }
    underWay.current = new AbortController()
    setSaving(true)
    setErrorMsg(null)
    try {
      await connectCompanionAccounts({
        baseUrl: pairedData.baseUrl,
        credentials: pairedData.credentials,
        accounts: chosen
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      underWay.current = null
      setSaving(false)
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
        <Pressable onPress={() => router.back()} accessibilityLabel="Back" style={styles.iconBtn}>
          <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
        </Pressable>
        <Text style={[styles.title, { color: theme.textPrimary }]}>Pair with EveryBox Desktop</Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 36 }]}
        keyboardShouldPersistTaps="handled"
      >
        <View
          style={[
            styles.infoCard,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.infoHdr}>
            <Laptop size={17} color={theme.accentText} />
            <Text style={[styles.infoTitle, { color: theme.textPrimary }]}>
              Sync Through EveryBox Desktop
            </Text>
          </View>
          <Text style={[styles.infoText, { color: theme.textSecondary }]}>
            Best for Classic Outlook or IT-restricted accounts you can&apos;t sign into directly on your phone. In EveryBox Desktop, open Settings › Phone Sync → Pair a Phone and scan the QR code with your Camera.
          </Text>
          <Text style={[styles.infoText, { color: theme.textMuted }]}>
            Note: Paired accounts sync from your Desktop app — EveryBox Desktop must be running on your PC. They sync on your Wi-Fi (staying readable offline away from home), or sync anywhere if both devices share a private VPN like Tailscale. For accounts you can sign into directly, direct login works anywhere even when your PC is off.
          </Text>
        </View>

        {!pairedData ? (
          <>
            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.textSecondary }]}>
                Pairing Link
              </Text>
              <TextInput
                value={pairingLink}
                onChangeText={setPairingLink}
                placeholder="everybox://pair-desktop?u=…"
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
              {parsedLink?.ok && (
                <Text style={[styles.accSub, { color: theme.textSecondary }]}>
                  Pairing will contact {parsedLink.urls.join(' or ')}
                </Text>
              )}
            </View>

            {errorMsg && (
              <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}>
                <Text style={[styles.errorText, { color: theme.danger }]}>{errorMsg}</Text>
              </View>
            )}

            {code && (
              <View
                accessibilityLiveRegion="polite"
                style={[styles.infoCard, { backgroundColor: theme.bgElevated, borderColor: theme.accent }]}
              >
                <Text style={[styles.infoTitle, { color: theme.textPrimary, flex: 0 }]}>Check your computer</Text>
                <Text style={[styles.code, { color: theme.textPrimary }]}>{code}</Text>
                <Text style={[styles.infoText, { color: theme.textSecondary }]}>
                  EveryBox on your computer is asking whether to pair this phone. Agree only if it shows this same code.
                </Text>
              </View>
            )}

            <Pressable
              disabled={pairing}
              onPress={() => void handlePair()}
              style={[styles.btn, { backgroundColor: theme.accentBtn, opacity: pairing ? 0.65 : 1 }]}
            >
              {pairing ? (
                <ActivityIndicator color={theme.onPrimary} />
              ) : (
                <Text style={[styles.btnText, { color: theme.onPrimary }]}>
                  Pair with Desktop
                </Text>
              )}
            </Pressable>
          </>
        ) : (
          <>
            <View style={styles.infoHdr}>
              <ShieldCheck size={16} color={theme.success} />
              <Text style={[styles.infoTitle, { color: theme.textPrimary }]}>
                Paired with {pairedData.hostName} — pick accounts to sync:
              </Text>
            </View>

            {pairedData.choices.map(({ account: acc, state }) => {
              const emailKey = acc.email.trim().toLowerCase()
              const isLocked = state === 'direct' || state === 'other-desktop'
              const checked = !isLocked && Boolean(selectedEmails[emailKey])
              return (
                <Pressable
                  key={emailKey}
                  disabled={isLocked}
                  onPress={() => {
                    if (isLocked) return
                    void Haptics.selectionAsync()
                    setSelectedEmails((prev) => ({ ...prev, [emailKey]: !prev[emailKey] }))
                  }}
                  style={[
                    styles.accRow,
                    {
                      backgroundColor: checked ? theme.bgSelected : theme.bgElevated,
                      borderColor: checked ? theme.accent : theme.borderSubtle,
                      opacity: isLocked ? 0.62 : 1
                    }
                  ]}
                >
                  <AccountBadge
                    icon={(acc.icon as AccountIconId) || 'briefcase'}
                    color={acc.color || '#3B82F6'}
                    size="md"
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.accName, { color: theme.textPrimary }]}>{acc.name}</Text>
                    <Text style={[styles.accSub, { color: theme.textMuted }]}>
                      {acc.email} · {acc.provider === 'outlook-local' ? 'Classic Outlook' : acc.provider.toUpperCase()}
                      {state === 'direct'
                        ? ' · Already connected directly'
                        : state === 'other-desktop'
                          ? ' · Paired with another desktop (remove it from this phone first)'
                          : state === 'refresh'
                            ? ' · Already paired (refreshes connection)'
                            : state === 'unproven'
                              ? ' · Already paired, but this computer could not be recognized as the same one. Choose it only if you unpaired this phone there; its mail will then go through this computer.'
                              : ''}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.checkCircle,
                      {
                        backgroundColor: checked ? theme.accentBtn : 'transparent',
                        borderColor: checked ? theme.accentBtn : theme.borderStrong
                      }
                    ]}
                  >
                    {checked && <Check size={14} color={theme.onPrimary} strokeWidth={3} />}
                  </View>
                </Pressable>
              )
            })}

            {errorMsg && (
              <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}>
                <Text style={[styles.errorText, { color: theme.danger }]}>{errorMsg}</Text>
              </View>
            )}

            <Pressable
              disabled={saving}
              onPress={() => void handleFinishConnect()}
              style={[styles.btn, { backgroundColor: theme.accentBtn, opacity: saving ? 0.65 : 1 }]}
            >
              {saving ? (
                <ActivityIndicator color={theme.onPrimary} />
              ) : (
                <Text style={[styles.btnText, { color: theme.onPrimary }]}>
                  Connect Selected Accounts
                </Text>
              )}
            </Pressable>
          </>
        )}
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
  iconBtn: { width: 48, height: 48, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 18, fontWeight: '700', flex: 1 },
  scroll: { padding: 16, gap: 16 },
  infoCard: { padding: 14, borderRadius: 12, borderWidth: 1, gap: 8 },
  infoHdr: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  infoTitle: { fontSize: 14, fontWeight: '700', flex: 1 },
  infoText: { fontSize: 13, lineHeight: 19 },
  code: { fontSize: 34, fontWeight: '800', letterSpacing: 3, textAlign: 'center' },
  fieldGroup: { gap: 6 },
  label: { fontSize: 12.5, fontWeight: '600' },
  input: { height: 48, borderRadius: 10, borderWidth: 1, paddingHorizontal: 12, fontSize: 15 },
  errorBox: { padding: 12, borderRadius: 10 },
  errorText: { fontSize: 13, fontWeight: '600' },
  btn: { height: 50, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  btnText: { fontSize: 15, fontWeight: '700' },
  accRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1
  },
  accName: { fontSize: 14.5, fontWeight: '700' },
  accSub: { fontSize: 12, marginTop: 2 },
  checkCircle: {
    width: 24,
    height: 24,
    borderRadius: 999,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center'
  }
})
