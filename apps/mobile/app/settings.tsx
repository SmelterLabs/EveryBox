import React, { useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Mail,
  Palette,
  Pencil,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react-native'
import {
  COLOR_SWATCHES,
  EVERYBOX_THEMES,
  formatHourLabel,
  getThemeTokens,
  MAIL_PROVIDER_PRESETS,
  THEME_IDS,
  weekdayName,
  type Account,
  type AccountIconId,
  type AccountRowStyle,
  type EveryBoxThemeTokens,
  type ThemeId
} from '@everybox/shared'
import {
  getNativeBridgeStatus,
  triggerBackgroundSyncNow
} from '../modules/everybox-mail-native/src'
import {
  AI_PROVIDER_DEFAULTS,
  saveAiApiKey,
  type MobileAiProvider
} from '../src/ai/mobileAi'
import { DEFAULT_GOOGLE_ANDROID_CLIENT_ID } from '../src/sync/oauthClients'
import { systemFirstDay, useMobileStore } from '../src/store/useMobileStore'
import { EmailStart } from '../src/components/EmailStart'
import { useExtrasStore } from '../src/store/useExtrasStore'
import { ScheduledMessagesSheet, SnippetManagerSheet, SpamSendersSheet, TrustedSendersSheet } from '../src/components/SettingsSheets'
import { AutopilotSheet } from '../src/components/AutopilotSheet'
import { WorkspaceSheet } from '../src/components/WorkflowSheets'
import { useActiveWorkspace, useWorkflowStore } from '../src/store/useWorkflowStore'
import { AccountBadge, AccountIconGlyph } from '../src/components/AccountBadge'

function ChoiceChip({
  label,
  group,
  active,
  theme,
  onPress
}: {
  label: string
  group: string
  active: boolean
  theme: EveryBoxThemeTokens
  onPress: () => void
}): React.ReactElement {
  return (
    <Pressable
      onPress={() => {
        void Haptics.selectionAsync()
        onPress()
      }}
      accessibilityRole="radio"
      accessibilityState={{ checked: active }}
      accessibilityLabel={`${group}: ${label}`}
      style={[
        styles.choiceChip,
        {
          backgroundColor: active ? theme.accentSoft : theme.bgElevated,
          borderColor: active ? theme.accent : theme.borderSubtle
        }
      ]}
    >
      <Text style={{ fontSize: 13, fontWeight: '600', color: active ? theme.accentText : theme.textSecondary }}>
        {label}
      </Text>
    </Pressable>
  )
}

function getSwatchCheckColor(hex: string): string {
  const clean = hex.replace('#', '').trim()
  if (clean.length !== 6) return '#ffffff'
  const toLinear = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return '#ffffff'
  const luminance = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
  return luminance > 0.35 ? '#0b1220' : '#ffffff'
}

function formatAccountSyncStatus(
  syncStatus: Account['syncStatus'],
  lastSyncAt?: number,
  isEnabled?: boolean
): string {
  if (isEnabled === false) return 'Paused'
  if (syncStatus === 'syncing') return 'Syncing…'
  if (syncStatus === 'error') return 'Sync error'
  if (!lastSyncAt) return 'Not synced yet'
  const diffMs = Math.max(0, Date.now() - lastSyncAt)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'Synced just now'
  if (mins < 60) return `Synced ${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `Synced ${hours}h ago`
  const days = Math.floor(hours / 24)
  return `Synced ${days}d ago`
}

const ACCOUNT_ICONS: AccountIconId[] = [
  'none',
  'home',
  'briefcase',
  'building',
  'flame',
  'rocket',
  'globe',
  'shield',
  'star',
  'heart',
  'code',
  'user',
  'sparkles'
]

const ROW_STYLES: { id: AccountRowStyle; label: string; desc: string }[] = [
  { id: 'gradient', label: 'Gradient', desc: 'Soft left wash + 3dp pill' },
  { id: 'bar', label: 'Bar', desc: '3dp vertical pill only' },
  { id: 'dot', label: 'Dot', desc: 'Badge on avatar only' }
]

export default function SettingsScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const rowStyle = useMobileStore((s) => s.rowStyle)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const backgroundSyncEnabled = useMobileStore((s) => s.backgroundSyncEnabled)
  const instantNotificationsEnabled = useMobileStore((s) => s.instantNotificationsEnabled)
  const setInstantNotificationsEnabled = useMobileStore((s) => s.setInstantNotificationsEnabled)
  const smartIntentBarEnabled = useMobileStore((s) => s.smartIntentBarEnabled)
  const firstDayOfWeek = useMobileStore((s) => s.firstDayOfWeek)
  const hourLabels = useMobileStore((s) => s.hourLabels)
  const setFirstDayOfWeek = useMobileStore((s) => s.setFirstDayOfWeek)
  const setHourLabels = useMobileStore((s) => s.setHourLabels)
  const setSmartIntentBarEnabled = useMobileStore((s) => s.setSmartIntentBarEnabled)
  const aiConfig = useMobileStore((s) => s.aiConfig)
  const accounts = useMobileStore((s) => s.accounts)
  const calendarFeeds = useMobileStore((s) => s.calendarFeeds)
  const setThemeId = useMobileStore((s) => s.setThemeId)
  const setRowStyle = useMobileStore((s) => s.setRowStyle)
  const setBackgroundSyncEnabled = useMobileStore((s) => s.setBackgroundSyncEnabled)
  const setAiConfig = useMobileStore((s) => s.setAiConfig)
  const exitDemoMode = useMobileStore((s) => s.exitDemoMode)
  const connectOAuthAccount = useMobileStore((s) => s.connectOAuthAccount)
  const updateAccountAppearance = useMobileStore((s) => s.updateAccountAppearance)
  const toggleAccountEnabled = useMobileStore((s) => s.toggleAccountEnabled)
  const removeAccount = useMobileStore((s) => s.removeAccount)
  const addIcsFeed = useMobileStore((s) => s.addIcsFeed)
  const removeIcsFeed = useMobileStore((s) => s.removeIcsFeed)
  const showToast = useMobileStore((s) => s.showToast)

  const [editingAccountId, setEditingAccountId] = useState<string | null>(null)
  const [editNameDraft, setEditNameDraft] = useState('')
  const [showAddAccount, setShowAddAccount] = useState(false)
  const [openSheet, setOpenSheet] = useState<'snippets' | 'scheduled' | 'trusted' | 'spam' | 'workspaces' | 'autopilot' | null>(null)
  const workspaceCount = useWorkflowStore((s) => s.workspaces.length)
  const activeWorkspace = useActiveWorkspace()
  const ensureWorkflowLoaded = useWorkflowStore((s) => s.ensureLoaded)
  useEffect(() => {
    ensureWorkflowLoaded()
  }, [ensureWorkflowLoaded])
  const snippetCount = useExtrasStore((st) => st.snippets.length)
  const blockRemoteImages = useExtrasStore((st) => st.blockRemoteImages)
  const setBlockRemoteImages = useExtrasStore((st) => st.setBlockRemoteImages)
  const trustedCount = useExtrasStore((st) => st.trustedImageSenders.length)
  const ensureExtrasLoaded = useExtrasStore((st) => st.ensureLoaded)
  useEffect(() => ensureExtrasLoaded(), [ensureExtrasLoaded])
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [feedName, setFeedName] = useState('')
  const [feedUrl, setFeedUrl] = useState('')
  const [addingFeed, setAddingFeed] = useState(false)
  const [aiApiKeyInput, setAiApiKeyInput] = useState('')
  const [googleLoading, setGoogleLoading] = useState(false)
  const reconnectOAuthAccount = useMobileStore((s) => s.reconnectOAuthAccount)
  const [reconnectingId, setReconnectingId] = useState<string | null>(null)
  const reconnect = async (accountId: string): Promise<void> => {
    setReconnectingId(accountId)
    try {
      await reconnectOAuthAccount(accountId)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), undefined, 5000)
    } finally {
      setReconnectingId(null)
    }
  }

  const hasBuiltInGoogle = DEFAULT_GOOGLE_ANDROID_CLIENT_ID.length > 0

  const handleOneTapGoogle = async () => {
    if (googleLoading) return
    setGoogleLoading(true)
    const palette = ['#3B82F6', '#34C77B', '#E87A48', '#A855F7', '#EC4899', '#14B8A6', '#F59E0B']
    const used = new Set(accounts.map((a) => a.color.toUpperCase()))
    const nextColor =
      palette.find((c) => !used.has(c.toUpperCase())) ?? palette[accounts.length % palette.length]
    try {
      await connectOAuthAccount({
        provider: 'gmail',
        clientId: DEFAULT_GOOGLE_ANDROID_CLIENT_ID,
        color: nextColor,
        icon: accounts.length === 0 ? 'home' : 'briefcase'
      })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      router.replace('/(tabs)')
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      showToast(err instanceof Error ? err.message : String(err), undefined, 3000)
    } finally {
      setGoogleLoading(false)
    }
  }

  const theme = getThemeTokens(themeId)
  const bridgeStatus = useMemo(() => getNativeBridgeStatus(), [])

  const featuredPresets = useMemo(
    () =>
      MAIL_PROVIDER_PRESETS.filter((p) => {
        if (hasBuiltInGoogle && p.id === 'gmail-oauth') return false
        return [
          'microsoft-365',
          'icloud',
          'fastmail',
          'yahoo',
          'zoho',
          'network-solutions',
          'gmail-imap',
          'custom-imap'
        ].includes(p.id)
      }),
    [hasBuiltInGoogle]
  )

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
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
        <Text style={[styles.title, { color: theme.textPrimary }]}>Accounts &amp; Settings</Text>
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 32 }]}>
        {/* 5-Theme Live Switcher */}
        <View style={styles.section}>
          <View style={styles.sectionHdr}>
            <Palette size={16} color={theme.accentText} />
            <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>Theme</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.themeRow}>
            {THEME_IDS.map((id: ThemeId) => {
              const t = EVERYBOX_THEMES[id]
              const active = id === themeId
              return (
                <Pressable
                  key={id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setThemeId(id)
                  }}
                  style={[
                    styles.themeCard,
                    {
                      backgroundColor: t.bgMain,
                      borderColor: active ? theme.accent : theme.borderStrong,
                      borderWidth: active ? 2 : 1
                    }
                  ]}
                >
                  <View style={styles.themeSwatches}>
                    <View style={[styles.swatchDot, { backgroundColor: t.bgSidebar }]} />
                    <View style={[styles.swatchDot, { backgroundColor: t.bgElevated }]} />
                    <View style={[styles.swatchDot, { backgroundColor: t.accentBtn }]} />
                  </View>
                  <Text style={[styles.themeName, { color: t.textPrimary }]}>{t.label}</Text>
                  {active && (
                    <View style={[styles.checkBadge, { backgroundColor: theme.accentBtn }]}>
                      <Check size={11} color="#ffffff" strokeWidth={3} />
                    </View>
                  )}
                </Pressable>
              )
            })}
          </ScrollView>
        </View>

        {/* Account Row Style Switcher */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: 8 }]}>
            Account Row Style
          </Text>
          <View style={styles.rowStyleGroup}>
            {ROW_STYLES.map((opt) => {
              const active = rowStyle === opt.id
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setRowStyle(opt.id)
                  }}
                  style={[
                    styles.rowStyleCard,
                    {
                      backgroundColor: active ? theme.bgSelected : theme.bgElevated,
                      borderColor: active ? theme.accent : theme.borderSubtle
                    }
                  ]}
                >
                  <Text
                    style={[
                      styles.rowStyleTitle,
                      { color: active ? theme.accentText : theme.textPrimary }
                    ]}
                  >
                    {opt.label}
                  </Text>
                  <Text style={[styles.rowStyleDesc, { color: theme.textMuted }]}>{opt.desc}</Text>
                </Pressable>
              )
            })}
          </View>
        </View>

        {/* Workspaces and Autopilot rules */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: 8 }]}>
            Workspaces and automation
          </Text>
          <View style={{ gap: 8 }}>
            {(
              [
                {
                  key: 'workspaces',
                  title: 'Workspaces',
                  desc: activeWorkspace
                    ? `Using ${activeWorkspace.name}`
                    : workspaceCount === 0
                      ? 'Save a set of accounts to switch to in one tap'
                      : `${workspaceCount} saved · showing all accounts`
                },
                {
                  key: 'autopilot',
                  title: 'Autopilot rules',
                  desc: 'Rules your desktop runs on new mail'
                }
              ] as const
            ).map((row) => (
              <Pressable
                key={row.key}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setOpenSheet(row.key)
                }}
                accessibilityRole="button"
                accessibilityLabel={`${row.title}. ${row.desc}`}
                style={[
                  styles.rowStyleCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle, flex: 0 }
                ]}
              >
                <Text style={[styles.rowStyleTitle, { color: theme.textPrimary }]}>{row.title}</Text>
                <Text style={[styles.rowStyleDesc, { color: theme.textMuted }]}>{row.desc}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* Writing and reading: snippets, scheduled messages, picture senders */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: 8 }]}>
            Writing and reading
          </Text>
          <View style={{ gap: 8 }}>
            <View
              style={[
                styles.accountCard,
                {
                  backgroundColor: theme.bgElevated,
                  borderColor: theme.borderSubtle,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12
                }
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowStyleTitle, { color: theme.textPrimary }]}>
                  Load images in emails
                </Text>
                <Text style={[styles.rowStyleDesc, { color: theme.textMuted, marginTop: 2 }]}>
                  Show remote images automatically when you open an email. Turn off to block them unless a sender is trusted.
                </Text>
              </View>
              <Switch
                value={!blockRemoteImages}
                onValueChange={(val) => {
                  void Haptics.selectionAsync()
                  setBlockRemoteImages(!val)
                }}
                accessibilityLabel="Load images in emails"
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>
            {(
              [
                {
                  key: 'snippets',
                  title: 'Snippets',
                  desc: snippetCount === 0 ? 'Reusable text for your messages' : `${snippetCount} saved`
                },
                {
                  key: 'scheduled',
                  title: 'Scheduled & unsent messages',
                  desc: 'Messages waiting to send, or that did not go out'
                },
                {
                  key: 'trusted',
                  title: 'Senders that load pictures',
                  desc: !blockRemoteImages
                    ? 'All remote images load automatically'
                    : trustedCount === 0
                      ? 'Pictures stay hidden until you ask'
                      : `${trustedCount} trusted`
                },
                {
                  key: 'spam',
                  title: 'Spam senders',
                  desc: 'Who you marked with Spam or Not spam'
                }
              ] as const
            ).map((row) => (
              <Pressable
                key={row.key}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setOpenSheet(row.key)
                }}
                accessibilityRole="button"
                accessibilityLabel={`${row.title}. ${row.desc}`}
                style={[
                  styles.rowStyleCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle, flex: 0 }
                ]}
              >
                <Text style={[styles.rowStyleTitle, { color: theme.textPrimary }]}>{row.title}</Text>
                <Text style={[styles.rowStyleDesc, { color: theme.textMuted }]}>{row.desc}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* Calendar: first day of the week and hour labels */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary, marginBottom: 8 }]}>Calendar</Text>
          <Text style={[styles.rowStyleDesc, { color: theme.textMuted, marginBottom: 6 }]}>First day of the week</Text>
          <View style={styles.choiceWrap}>
            {(
              [
                { id: 'system', label: `Device region (${weekdayName(systemFirstDay(), undefined)})` },
                { id: 'sunday', label: weekdayName(0, undefined, 'long') },
                { id: 'monday', label: weekdayName(1, undefined, 'long') },
                { id: 'saturday', label: weekdayName(6, undefined, 'long') }
              ] as const
            ).map((opt) => (
              <ChoiceChip
                key={opt.id}
                label={opt.label}
                group="First day of the week"
                active={firstDayOfWeek === opt.id}
                theme={theme}
                onPress={() => setFirstDayOfWeek(opt.id)}
              />
            ))}
          </View>
          <Text style={[styles.rowStyleDesc, { color: theme.textMuted, marginTop: 12, marginBottom: 6 }]}>
            Hours in the calendar and time pickers
          </Text>
          <View style={styles.choiceWrap}>
            {(
              [
                { id: 'system', label: `Device region (${formatHourLabel(15, undefined)})` },
                { id: 'us', label: '12-hour (3 PM)' }
              ] as const
            ).map((opt) => (
              <ChoiceChip
                key={opt.id}
                label={opt.label}
                group="Hours"
                active={hourLabels === opt.id}
                theme={theme}
                onPress={() => setHourLabels(opt.id)}
              />
            ))}
          </View>
        </View>

        {/* Smart Intent Bar Toggle */}
        <View style={styles.section}>
          <View
            style={[
              styles.accountCard,
              {
                backgroundColor: theme.bgElevated,
                borderColor: theme.borderSubtle,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12
              }
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowStyleTitle, { color: theme.textPrimary }]}>
                Smart Intent Bar
              </Text>
              <Text style={[styles.rowStyleDesc, { color: theme.textMuted, marginTop: 2 }]}>
                Show color-coded quick action slots and live Inbox previews in Search on phone and tablet. Runs 100% locally.
              </Text>
            </View>
            <Switch
              value={smartIntentBarEnabled}
              onValueChange={(val) => {
                void Haptics.selectionAsync()
                setSmartIntentBarEnabled(val)
              }}
              trackColor={{ false: theme.borderStrong, true: theme.accent }}
              thumbColor="#ffffff"
            />
          </View>
        </View>

        {/* Connected Accounts */}
        <View style={styles.section}>
          <View style={styles.sectionHdr}>
            <Mail size={16} color={theme.accentText} />
            <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
              {isDemoMode
                ? `Demo Accounts (${accounts.length})`
                : `Connected Accounts (${accounts.length})`}
            </Text>
          </View>
          {accounts.map((acc) => {
            const isEditing = editingAccountId === acc.id
            const accountError =
              (acc as { lastError?: string }).lastError || acc.syncError || undefined
            const syncLabel = formatAccountSyncStatus(acc.syncStatus, acc.lastSyncAt, acc.isEnabled)
            return (
              <View
                key={acc.id}
                style={[
                  styles.accountCard,
                  {
                    backgroundColor: theme.bgElevated,
                    borderColor: isEditing ? theme.accent : theme.borderSubtle,
                    opacity: acc.isEnabled === false ? 0.72 : 1
                  }
                ]}
              >
                <Pressable
                  onPress={() => {
                    void Haptics.selectionAsync()
                    if (isEditing) {
                      setEditingAccountId(null)
                    } else {
                      setEditingAccountId(acc.id)
                      setEditNameDraft(acc.name)
                    }
                  }}
                  style={styles.accountRowInner}
                >
                  <AccountBadge icon={acc.icon} color={acc.color} size="md" />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.accName, { color: theme.textPrimary }]}>{acc.name}</Text>
                    <Text style={[styles.accEmail, { color: theme.textMuted }]}>{acc.email}</Text>
                  </View>
                  <View style={[styles.providerTag, { backgroundColor: theme.bgMain }]}>
                    <Text style={[styles.providerText, { color: theme.textSecondary }]}>
                      {acc.isDemo ? 'DEMO' : acc.provider.toUpperCase()}
                    </Text>
                  </View>
                  <View style={styles.smallIconBtn}>
                    <Pencil size={15} color={isEditing ? theme.accentText : theme.textMuted} />
                  </View>
                  {!acc.isDemo && (
                    <Pressable
                      onPress={() => {
                        Alert.alert(
                          'Remove account?',
                          'This removes the account and its local cache from this phone.',
                          [
                            { text: 'Cancel', style: 'cancel' },
                            {
                              text: 'Remove',
                              style: 'destructive',
                              onPress: () => {
                                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
                                void removeAccount(acc.id)
                              }
                            }
                          ]
                        )
                      }}
                      accessibilityLabel={`Remove ${acc.name}`}
                      style={styles.removeIconBtn}
                    >
                      <Trash2 size={17} color={theme.danger} />
                    </Pressable>
                  )}
                </Pressable>

                <View
                  style={[
                    styles.accountStatusBar,
                    { borderTopColor: theme.borderSubtle }
                  ]}
                >
                  <View style={{ flex: 1, paddingRight: 8 }}>
                    <Text
                      style={[
                        styles.syncStatusText,
                        {
                          color:
                            acc.syncStatus === 'error'
                              ? theme.danger
                              : acc.syncStatus === 'syncing'
                                ? theme.accentText
                                : theme.textMuted
                        }
                      ]}
                    >
                      {syncLabel}
                    </Text>
                    {accountError ? (
                      <Text
                        numberOfLines={2}
                        style={[styles.syncErrorText, { color: theme.danger }]}
                      >
                        {accountError}
                      </Text>
                    ) : null}
                  </View>
                  {!acc.isDemo && (
                    <View style={styles.enableRow}>
                      <Text style={[styles.enableLabel, { color: theme.textMuted }]}>
                        {acc.isEnabled === false ? 'Paused' : 'Active'}
                      </Text>
                      <Switch
                        value={acc.isEnabled !== false}
                        onValueChange={(v) => {
                          void Haptics.selectionAsync()
                          toggleAccountEnabled(acc.id, v)
                        }}
                        accessibilityLabel={`Enable or pause ${acc.name}`}
                        trackColor={{ false: theme.borderStrong, true: theme.accent }}
                        thumbColor="#ffffff"
                      />
                    </View>
                  )}
                </View>

                {isEditing && (
                  <View
                    style={[
                      styles.accountEditor,
                      { borderTopColor: theme.borderSubtle }
                    ]}
                  >
                    <Text style={[styles.editorLabel, { color: theme.textSecondary }]}>
                      Display Name
                    </Text>
                    <TextInput
                      value={editNameDraft}
                      onChangeText={setEditNameDraft}
                      onEndEditing={() => {
                        if (editNameDraft.trim() && editNameDraft.trim() !== acc.name) {
                          updateAccountAppearance(acc.id, { name: editNameDraft.trim() })
                        }
                      }}
                      placeholder="Account label"
                      placeholderTextColor={theme.textMuted}
                      style={[
                        styles.editorInput,
                        {
                          backgroundColor: theme.bgMain,
                          borderColor: theme.borderStrong,
                          color: theme.textPrimary
                        }
                      ]}
                    />

                    {(acc.provider === 'imap' || acc.provider === 'gmail' || acc.provider === 'microsoft') && !acc.isDemo && (
                      <Pressable
                        disabled={reconnectingId !== null}
                        onPress={() =>
                          acc.provider === 'imap'
                            ? router.push({ pathname: '/add-account', params: { accountId: acc.id } })
                            : void reconnect(acc.id)
                        }
                        accessibilityRole="button"
                        style={[
                          styles.signInBtn,
                          {
                            backgroundColor: theme.bgMain,
                            borderColor: theme.borderStrong,
                            opacity: reconnectingId === acc.id ? 0.6 : 1
                          }
                        ]}
                      >
                        <Text style={[styles.accName, { color: theme.accentText }]}>
                          {acc.provider === 'imap' ? 'Change password or servers' : 'Sign in again'}
                        </Text>
                      </Pressable>
                    )}

                    <Text style={[styles.editorLabel, { color: theme.textSecondary }]}>Color</Text>
                    <View style={styles.swatchGrid}>
                      {COLOR_SWATCHES.map((hex) => {
                        const selected = acc.color.toUpperCase() === hex.toUpperCase()
                        return (
                          <Pressable
                            key={hex}
                            onPress={() => {
                              void Haptics.selectionAsync()
                              updateAccountAppearance(acc.id, { color: hex })
                            }}
                            accessibilityLabel={`Color ${hex}`}
                            style={[
                              styles.colorSwatch,
                              {
                                backgroundColor: hex,
                                borderColor: selected ? theme.textPrimary : 'transparent',
                                borderWidth: selected ? 2.5 : 0
                              }
                            ]}
                          >
                            {selected && (
                              <Check
                                size={14}
                                color={getSwatchCheckColor(hex)}
                                strokeWidth={3}
                              />
                            )}
                          </Pressable>
                        )
                      })}
                    </View>

                    <Text style={[styles.editorLabel, { color: theme.textSecondary }]}>Icon</Text>
                    <View style={styles.iconGrid}>
                      {ACCOUNT_ICONS.map((ic) => {
                        const selected = (acc.icon || 'none') === ic
                        return (
                          <Pressable
                            key={ic}
                            onPress={() => {
                              void Haptics.selectionAsync()
                              updateAccountAppearance(acc.id, { icon: ic })
                            }}
                            accessibilityLabel={`Icon ${ic}`}
                            style={[
                              styles.iconChoice,
                              {
                                backgroundColor: selected ? theme.accentSoft : theme.bgMain,
                                borderColor: selected ? theme.accent : theme.borderSubtle
                              }
                            ]}
                          >
                            {ic === 'none' ? (
                              <View
                                style={{
                                  width: 10,
                                  height: 10,
                                  borderRadius: 999,
                                  backgroundColor: acc.color
                                }}
                              />
                            ) : (
                              <AccountIconGlyph
                                icon={ic}
                                size={15}
                                color={selected ? theme.accentText : theme.textSecondary}
                              />
                            )}
                          </Pressable>
                        )
                      })}
                    </View>
                  </View>
                )}
              </View>
            )
          })}
          {isDemoMode && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                exitDemoMode()
                router.replace('/onboarding')
              }}
              style={[
                styles.providerTag,
                {
                  backgroundColor: theme.dangerSoft,
                  alignSelf: 'flex-start',
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  marginTop: 4
                }
              ]}
            >
              <Text style={[styles.providerText, { color: theme.danger }]}>
                Exit Demo Mode &amp; Start Fresh
              </Text>
            </Pressable>
          )}
        </View>

        {/* Add Another Account (collapsible) */}
        <View style={styles.section}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setShowAddAccount((v) => !v)
            }}
            style={[
              styles.collapseHdr,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Plus size={16} color={theme.accentText} />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                Add Another Account
              </Text>
            </View>
            {showAddAccount ? (
              <ChevronDown size={17} color={theme.textMuted} />
            ) : (
              <ChevronRight size={17} color={theme.textMuted} />
            )}
          </Pressable>

          {showAddAccount && (
            <>
              <EmailStart theme={theme} onGoogle={hasBuiltInGoogle ? () => void handleOneTapGoogle() : undefined} />
              {hasBuiltInGoogle && (
                <Pressable
                  disabled={googleLoading}
                  onPress={() => void handleOneTapGoogle()}
                  style={[
                    styles.presetRow,
                    {
                      backgroundColor: theme.accentBtn,
                      borderColor: theme.accentBtn,
                      alignItems: 'center',
                      paddingVertical: 14,
                      opacity: googleLoading ? 0.7 : 1
                    }
                  ]}
                >
                  {googleLoading ? (
                    <ActivityIndicator color={theme.onPrimary} />
                  ) : (
                    <Text style={[styles.presetName, { color: theme.onPrimary, fontSize: 15 }]}>
                      Continue with Google (Gmail + Calendar)
                    </Text>
                  )}
                </Pressable>
              )}
              {featuredPresets.map((preset) => (
                <Pressable
                  key={preset.id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    router.push({ pathname: '/add-account', params: { presetId: preset.id } })
                  }}
                  style={[
                    styles.presetRow,
                    { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                  ]}
                >
                  <Text style={[styles.presetName, { color: theme.textPrimary }]}>
                    {preset.id === 'gmail-imap' ? 'Gmail (App Password fallback)' : preset.name}
                  </Text>
                  <Text style={[styles.presetHint, { color: theme.textMuted }]}>
                    {preset.id === 'gmail-imap'
                      ? 'Only needed if you prefer a 16-letter Google App Password instead of 1-tap Google Sign-In.'
                      : preset.setupHint}
                  </Text>
                </Pressable>
              ))}
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync()
                  router.push('/pair-desktop')
                }}
                style={[
                  styles.presetRow,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
                ]}
              >
                <Text style={[styles.presetName, { color: theme.accentText }]}>
                  Pair with EveryBox Desktop (Classic Outlook / Corporate)
                </Text>
                <Text style={[styles.presetHint, { color: theme.textMuted }]}>
                  Secondary option for accounts you can&apos;t sign into directly. Requires EveryBox Desktop running on your PC — syncs on Wi-Fi, or anywhere with a VPN like Tailscale.
                </Text>
              </Pressable>
            </>
          )}
        </View>

        {/* Advanced (collapsed by default so everyday Settings stays calm) */}
        <View style={styles.section}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setShowAdvanced((v) => !v)
            }}
            style={[
              styles.collapseHdr,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>Advanced</Text>
              <Text style={[styles.accEmail, { color: theme.textMuted }]}>
                Private AI, background sync, calendar feeds &amp; diagnostics
              </Text>
            </View>
            {showAdvanced ? (
              <ChevronDown size={17} color={theme.textMuted} />
            ) : (
              <ChevronRight size={17} color={theme.textMuted} />
            )}
          </Pressable>
        </View>

        {showAdvanced && (
          <>

        {/* Private AI ($0 / BYO Key) */}
        <View style={styles.section}>
          <View style={styles.sectionHdr}>
            <Sparkles size={16} color={theme.accentText} />
            <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
              Private AI (Off by Default)
            </Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {(
              [
                { id: 'off', label: 'Off' },
                { id: 'local-openai', label: 'Local / LAN' },
                { id: 'anthropic', label: 'Anthropic' },
                { id: 'gemini', label: 'Gemini' },
                { id: 'openai', label: 'OpenAI' },
                { id: 'xai', label: 'xAI' }
              ] as Array<{ id: MobileAiProvider; label: string }>
            ).map((opt) => {
              const active = aiConfig.provider === opt.id
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    const def = opt.id !== 'off' ? AI_PROVIDER_DEFAULTS[opt.id] : null
                    setAiConfig({
                      provider: opt.id,
                      model: def ? def.defaultModel : ''
                    })
                  }}
                  style={[
                    styles.providerTag,
                    {
                      backgroundColor: active ? theme.accentSoft : theme.bgElevated,
                      borderColor: active ? theme.accent : theme.borderSubtle,
                      borderWidth: 1,
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      borderRadius: 999
                    }
                  ]}
                >
                  <Text
                    style={[
                      styles.providerText,
                      { color: active ? theme.accentText : theme.textSecondary }
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>

          {aiConfig.provider !== 'off' && (
            <View
              style={[
                styles.bridgeCard,
                { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
              ]}
            >
              <Text style={[styles.accEmail, { color: theme.textSecondary }]}>
                {AI_PROVIDER_DEFAULTS[aiConfig.provider].hint}
              </Text>

              {AI_PROVIDER_DEFAULTS[aiConfig.provider].needsUrl && (
                <TextInput
                  value={aiConfig.endpointUrl}
                  onChangeText={(endpointUrl) => setAiConfig({ endpointUrl })}
                  placeholder="http://192.168.1.100:11434/v1"
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{
                    height: 40,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.borderStrong,
                    backgroundColor: theme.bgMain,
                    color: theme.textPrimary,
                    paddingHorizontal: 10,
                    fontSize: 13.5
                  }}
                />
              )}

              <TextInput
                value={aiConfig.model}
                onChangeText={(model) => setAiConfig({ model })}
                placeholder={`Model (${AI_PROVIDER_DEFAULTS[aiConfig.provider].defaultModel})`}
                placeholderTextColor={theme.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  height: 40,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.borderStrong,
                  backgroundColor: theme.bgMain,
                  color: theme.textPrimary,
                  paddingHorizontal: 10,
                  fontSize: 13.5
                }}
              />

              {AI_PROVIDER_DEFAULTS[aiConfig.provider].needsKey && (
                <>
                  <TextInput
                    value={aiApiKeyInput}
                    onChangeText={setAiApiKeyInput}
                    placeholder="Paste API key (stored in Android Keystore)"
                    placeholderTextColor={theme.textMuted}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      height: 40,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.borderStrong,
                      backgroundColor: theme.bgMain,
                      color: theme.textPrimary,
                      paddingHorizontal: 10,
                      fontSize: 13.5
                    }}
                  />
                  <Pressable
                    onPress={async () => {
                      if (!aiApiKeyInput.trim()) return
                      await saveAiApiKey(aiConfig.provider, aiApiKeyInput)
                      setAiApiKeyInput('')
                      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
                      showToast('Saved API key in Android Keystore', undefined, 2200)
                    }}
                    style={[
                      styles.providerTag,
                      {
                        backgroundColor: theme.accentBtn,
                        alignSelf: 'flex-start',
                        paddingHorizontal: 14,
                        paddingVertical: 8
                      }
                    ]}
                  >
                    <Text style={[styles.providerText, { color: theme.onPrimary }]}>
                      Save Key to Keystore
                    </Text>
                  </Pressable>
                </>
              )}
            </View>
          )}
        </View>

        {/* New mail while the app is closed */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            New Mail While EveryBox Is Closed
          </Text>
          <View
            style={[
              styles.bridgeCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <View style={{ flex: 1, paddingRight: 12 }}>
                <Text style={[styles.accName, { color: theme.textPrimary }]}>
                  Check every 15 minutes
                </Text>
                <Text style={[styles.accEmail, { color: theme.textMuted }]}>
                  Checks every account and notifies you of new mail and sign-in codes. Android may wait longer
                  when the phone has been sitting idle.
                </Text>
              </View>
              <Switch
                value={backgroundSyncEnabled}
                onValueChange={(v) => {
                  void Haptics.selectionAsync()
                  setBackgroundSyncEnabled(v)
                }}
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
              <View style={{ flex: 1, paddingRight: 12 }}>
                <Text style={[styles.accName, { color: theme.textPrimary }]}>
                  Instant notifications
                </Text>
                <Text style={[styles.accEmail, { color: theme.textMuted }]}>
                  Keeps a connection open so IMAP mail is announced in about ten seconds and other accounts within
                  a minute or two. Uses more battery, and Android shows a small permanent notification while
                  it is on.
                </Text>
              </View>
              <Switch
                value={instantNotificationsEnabled}
                onValueChange={(v) => {
                  void Haptics.selectionAsync()
                  setInstantNotificationsEnabled(v)
                }}
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>
            <Pressable
              onPress={async () => {
                void Haptics.selectionAsync()
                await triggerBackgroundSyncNow()
                showToast('Queued background check now', undefined, 2000)
              }}
              style={[
                styles.providerTag,
                { backgroundColor: theme.accentSoft, alignSelf: 'flex-start', marginTop: 4 }
              ]}
            >
              <Text style={[styles.providerText, { color: theme.accentText }]}>
                Run Background Check Now
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Subscribed .ics Calendar Feeds */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
            Subscribed Calendar Feeds (.ics)
          </Text>
          {calendarFeeds.map((feed) => (
            <View
              key={feed.id}
              style={[
                styles.accountRow,
                { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.accName, { color: theme.textPrimary }]}>{feed.name}</Text>
                <Text numberOfLines={1} style={[styles.accEmail, { color: theme.textMuted }]}>
                  {feed.url}
                </Text>
              </View>
              <Pressable
                onPress={() => removeIcsFeed(feed.id)}
                accessibilityLabel={`Remove ${feed.name}`}
                style={styles.iconBtn}
              >
                <Trash2 size={17} color={theme.danger} />
              </Pressable>
            </View>
          ))}
          <View
            style={[
              styles.bridgeCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <TextInput
              value={feedName}
              onChangeText={setFeedName}
              placeholder="Calendar name (e.g. Family, Holidays)"
              placeholderTextColor={theme.textMuted}
              style={{
                height: 40,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.borderStrong,
                backgroundColor: theme.bgMain,
                color: theme.textPrimary,
                paddingHorizontal: 10,
                fontSize: 13.5
              }}
            />
            <TextInput
              value={feedUrl}
              onChangeText={setFeedUrl}
              placeholder="https://.../calendar.ics"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                height: 40,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.borderStrong,
                backgroundColor: theme.bgMain,
                color: theme.textPrimary,
                paddingHorizontal: 10,
                fontSize: 13.5
              }}
            />
            <Pressable
              disabled={addingFeed}
              onPress={async () => {
                if (!feedUrl.trim()) return
                setAddingFeed(true)
                try {
                  await addIcsFeed(feedName, feedUrl)
                  setFeedName('')
                  setFeedUrl('')
                } catch (err) {
                  showToast(err instanceof Error ? err.message : String(err), undefined, 2600)
                } finally {
                  setAddingFeed(false)
                }
              }}
              style={[
                styles.providerTag,
                {
                  backgroundColor: theme.accentBtn,
                  alignSelf: 'flex-start',
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  opacity: addingFeed ? 0.6 : 1
                }
              ]}
            >
              <Text style={[styles.providerText, { color: theme.onPrimary }]}>
                {addingFeed ? 'Subscribing…' : 'Subscribe to .ics Feed'}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Native Kotlin Bridge Status Readout */}
        <View style={styles.section}>
          <View style={styles.sectionHdr}>
            <Cpu size={16} color={theme.success} />
            <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
              Native Android Mail Bridge
            </Text>
          </View>
          <View
            style={[
              styles.bridgeCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
            ]}
          >
            <View style={styles.bridgeRow}>
              <ShieldCheck
                size={18}
                color={bridgeStatus.ready ? theme.success : theme.amber}
                strokeWidth={2.2}
              />
              <Text style={[styles.bridgeStatus, { color: theme.textPrimary }]}>
                {bridgeStatus.engine} · {bridgeStatus.ready ? 'Connected' : 'Fallback'}
              </Text>
            </View>
            <Text style={[styles.bridgeDetail, { color: theme.textSecondary }]}>
              Platform: {bridgeStatus.platform} · Android SDK API {bridgeStatus.sdkInt}
            </Text>
            {bridgeStatus.capabilities && bridgeStatus.capabilities.length > 0 && (
              <Text style={[styles.bridgeDetail, { color: theme.textMuted }]}>
                Capabilities: {bridgeStatus.capabilities.join(' · ')}
              </Text>
            )}
          </View>
        </View>
          </>
        )}
      </ScrollView>
      <WorkspaceSheet visible={openSheet === 'workspaces'} theme={theme} onClose={() => setOpenSheet(null)} />
      <AutopilotSheet visible={openSheet === 'autopilot'} theme={theme} onClose={() => setOpenSheet(null)} />
      <SnippetManagerSheet visible={openSheet === 'snippets'} theme={theme} onClose={() => setOpenSheet(null)} />
      <ScheduledMessagesSheet visible={openSheet === 'scheduled'} theme={theme} onClose={() => setOpenSheet(null)} />
      <TrustedSendersSheet visible={openSheet === 'trusted'} theme={theme} onClose={() => setOpenSheet(null)} />
      <SpamSendersSheet visible={openSheet === 'spam'} theme={theme} onClose={() => setOpenSheet(null)} />
    </View>
  )
}

const styles = StyleSheet.create({
  signInBtn: { minHeight: 46, borderRadius: 10, borderWidth: 1, paddingHorizontal: 14, justifyContent: 'center' },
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
  title: { fontSize: 19, fontWeight: '700' },
  scroll: { padding: 16, gap: 22 },
  section: { gap: 8 },
  sectionHdr: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  sectionTitle: { fontSize: 14.5, fontWeight: '700' },
  themeRow: { gap: 10, paddingVertical: 2 },
  themeCard: {
    width: 112,
    padding: 12,
    borderRadius: 14,
    justifyContent: 'space-between',
    gap: 10
  },
  themeSwatches: { flexDirection: 'row', gap: 6 },
  swatchDot: {
    width: 16,
    height: 16,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(148,163,184,0.35)'
  },
  themeName: { fontSize: 13, fontWeight: '700' },
  checkBadge: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 18,
    height: 18,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  rowStyleGroup: { flexDirection: 'row', gap: 8 },
  choiceWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choiceChip: { minHeight: 48, justifyContent: 'center', borderWidth: 1, borderRadius: 12, paddingHorizontal: 14 },
  rowStyleCard: {
    flex: 1,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1
  },
  rowStyleTitle: { fontSize: 13.5, fontWeight: '700' },
  rowStyleDesc: { fontSize: 11.5, marginTop: 3 },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1
  },
  accountCard: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden'
  },
  accountRowInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12
  },
  smallIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  removeIconBtn: {
    width: 44,
    height: 44,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  accountStatusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8
  },
  syncStatusText: {
    fontSize: 12,
    fontWeight: '600'
  },
  syncErrorText: {
    fontSize: 11.5,
    marginTop: 2,
    lineHeight: 16
  },
  enableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  enableLabel: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  accountEditor: {
    borderTopWidth: 1,
    padding: 12,
    gap: 10
  },
  editorLabel: {
    fontSize: 12,
    fontWeight: '600'
  },
  editorInput: {
    height: 40,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    fontSize: 14
  },
  swatchGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10
  },
  colorSwatch: {
    width: 30,
    height: 30,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  iconGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  iconChoice: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  collapseHdr: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1
  },
  accName: { fontSize: 14.5, fontWeight: '700' },
  accEmail: { fontSize: 12.5, marginTop: 1 },
  providerTag: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  providerText: { fontSize: 11, fontWeight: '700' },
  presetRow: { padding: 12, borderRadius: 12, borderWidth: 1 },
  presetName: { fontSize: 14, fontWeight: '700' },
  presetHint: { fontSize: 12.5, marginTop: 3, lineHeight: 18 },
  bridgeCard: { padding: 14, borderRadius: 12, borderWidth: 1, gap: 6 },
  bridgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bridgeStatus: { fontSize: 14, fontWeight: '700' },
  bridgeDetail: { fontSize: 12.5, fontVariant: ['tabular-nums'] }
})
