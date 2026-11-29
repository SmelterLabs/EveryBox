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
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { ArrowLeft, Check, Laptop, ShieldCheck } from 'lucide-react-native'
import { getThemeTokens, type AccountIconId } from '@everybox/shared'
import {
  pairWithDesktopBridge,
  type CompanionDesktopAccount
} from '../src/sync/companionClient'
import { useMobileStore } from '../src/store/useMobileStore'
import { AccountBadge } from '../src/components/AccountBadge'
import { listAccounts, openMobileDb, type StoredAccount } from '../src/db/mobileDatabase'

export default function PairDesktopScreen() {
  const router = useRouter()
  const params = useLocalSearchParams<{ u?: string; c?: string }>()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const storeAccounts = useMobileStore((s) => s.accounts)
  const connectCompanionAccounts = useMobileStore((s) => s.connectCompanionAccounts)
  const theme = getThemeTokens(themeId)

  const [dbAccounts, setDbAccounts] = useState<StoredAccount[]>([])

  const loadExistingAccounts = useCallback(async (): Promise<StoredAccount[]> => {
    try {
      await openMobileDb()
      const rows = listAccounts()
      setDbAccounts(rows)
      return rows
    } catch {
      return storeAccounts
    }
  }, [storeAccounts])

  useEffect(() => {
    void loadExistingAccounts()
  }, [loadExistingAccounts])

  const existingByEmail = useMemo(() => {
    const map = new Map<string, StoredAccount>()
    for (const a of dbAccounts.length > 0 ? dbAccounts : storeAccounts) {
      map.set(a.email.trim().toLowerCase(), a)
    }
    return map
  }, [dbAccounts, storeAccounts])

  const initialUrl = typeof params.u === 'string' ? params.u : ''
  const initialCode = typeof params.c === 'string' ? params.c : ''

  const [desktopUrl, setDesktopUrl] = useState(initialUrl)
  const [pairingCode, setPairingCode] = useState(initialCode)
  const [pairing, setPairing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const autoPairedRef = useRef(false)

  const [pairedData, setPairedData] = useState<{
    baseUrl: string
    token: string
    hostName: string
    accounts: CompanionDesktopAccount[]
  } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})

  const runPair = useCallback(
    async (urlInput: string, codeInput: string) => {
      setErrorMsg(null)
      if (!urlInput.trim()) {
        setErrorMsg('Enter the Desktop address shown in EveryBox Desktop Settings › Phone Sync.')
        return
      }
      if (codeInput.replace(/\s+/g, '').length !== 6) {
        setErrorMsg('Enter the 6-digit pairing code shown in EveryBox Desktop.')
        return
      }
      setPairing(true)
      try {
        const [existingList, res] = await Promise.all([
          loadExistingAccounts(),
          pairWithDesktopBridge(urlInput, codeInput)
        ])
        const existingMap = new Map<string, StoredAccount>()
        for (const ex of existingList) {
          existingMap.set(ex.email.trim().toLowerCase(), ex)
        }
        setPairedData(res)
        // Select only Desktop accounts that are not already on this phone
        const defaults: Record<string, boolean> = {}
        for (const acc of res.accounts) {
          defaults[acc.id] = !existingMap.has(acc.email.trim().toLowerCase())
        }
        setSelectedIds(defaults)
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      } catch (err) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        setPairing(false)
      }
    },
    [loadExistingAccounts]
  )

  useEffect(() => {
    if (autoPairedRef.current) return
    if (initialUrl.trim() && initialCode.replace(/\s+/g, '').length === 6) {
      autoPairedRef.current = true
      setDesktopUrl(initialUrl)
      setPairingCode(initialCode)
      void runPair(initialUrl, initialCode)
    }
  }, [initialUrl, initialCode, runPair])

  const handlePair = async () => {
    await runPair(desktopUrl, pairingCode)
  }

  const handleFinishConnect = async () => {
    if (!pairedData) return
    const chosen = pairedData.accounts.filter((a) => selectedIds[a.id])
    if (chosen.length === 0) {
      setErrorMsg('Select at least one account to sync from your Desktop.')
      return
    }
    setSaving(true)
    setErrorMsg(null)
    try {
      await connectCompanionAccounts({
        baseUrl: pairedData.baseUrl,
        token: pairedData.token,
        accounts: chosen
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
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
                Desktop Address
              </Text>
              <TextInput
                value={desktopUrl}
                onChangeText={setDesktopUrl}
                placeholder="http://192.168.1.50:47832"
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

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.textSecondary }]}>
                6-Digit Pairing Code
              </Text>
              <TextInput
                value={pairingCode}
                onChangeText={setPairingCode}
                placeholder="123456"
                placeholderTextColor={theme.textMuted}
                keyboardType="number-pad"
                maxLength={7}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.bgElevated,
                    borderColor: theme.borderStrong,
                    color: theme.textPrimary,
                    fontSize: 20,
                    fontWeight: '700',
                    letterSpacing: 4
                  }
                ]}
              />
            </View>

            {errorMsg && (
              <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}>
                <Text style={[styles.errorText, { color: theme.danger }]}>{errorMsg}</Text>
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

            {pairedData.accounts.map((acc) => {
              const existing = existingByEmail.get(acc.email.trim().toLowerCase())
              const isAlreadyDirect = Boolean(existing && existing.provider !== 'companion')
              const isAlreadyCompanion = Boolean(existing && existing.provider === 'companion')
              const checked = !isAlreadyDirect && Boolean(selectedIds[acc.id])
              return (
                <Pressable
                  key={acc.id}
                  disabled={isAlreadyDirect}
                  onPress={() => {
                    if (isAlreadyDirect) return
                    void Haptics.selectionAsync()
                    setSelectedIds((prev) => ({ ...prev, [acc.id]: !prev[acc.id] }))
                  }}
                  style={[
                    styles.accRow,
                    {
                      backgroundColor: checked ? theme.bgSelected : theme.bgElevated,
                      borderColor: checked ? theme.accent : theme.borderSubtle,
                      opacity: isAlreadyDirect ? 0.62 : 1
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
                      {isAlreadyDirect
                        ? ' · Already connected directly'
                        : isAlreadyCompanion
                          ? ' · Already paired (refreshes connection)'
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
