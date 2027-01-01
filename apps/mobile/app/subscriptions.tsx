import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { Archive, MailX, Newspaper } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../src/store/useMobileStore'
import { desktopLink, useAccountScope } from '../src/store/useWorkflowStore'
import {
  httpsUrlOnly,
  accountInScope,
  groupLocalSubscriptions,
  phoneThreadId,
  shortWhen,
  type MobileSubscription
} from '../src/data/workflowLogic'
import { offerCompose } from '../src/data/composeHandoff'
import { actOnCompanionSubscription, companionDesktopAccountId, listCompanionSubscriptions } from '../src/sync/companionClient'
import { ScreenHeader } from '../src/components/ScreenHeader'
import { AccountBadge } from '../src/components/AccountBadge'

/**
 * Subscriptions: every mailing list that writes to you, biggest first, with a way to leave it
 * and to clear its mail out of the Inbox in one go.
 */
export default function SubscriptionsScreen(): React.JSX.Element {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const threads = useMobileStore((s) => s.threads)
  const accounts = useMobileStore((s) => s.accounts)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const bulkThreadAction = useMobileStore((s) => s.bulkThreadAction)
  const triggerSync = useMobileStore((s) => s.triggerSync)
  const showToast = useMobileStore((s) => s.showToast)
  const scope = useAccountScope()
  const theme = getThemeTokens(themeId)

  const [fromDesktop, setFromDesktop] = useState<MobileSubscription[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [desktopError, setDesktopError] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  // Senders dealt with on this screen drop out of the list straight away
  const [handled, setHandled] = useState<Set<string>>(new Set())

  const loadDesktop = useCallback(async (): Promise<void> => {
    if (isDemoMode) return
    const link = desktopLink()
    if (!link) {
      setFromDesktop(null)
      return
    }
    setLoading(true)
    setDesktopError(null)
    try {
      const groups = await listCompanionSubscriptions(link.channel)
      setFromDesktop(
        groups
          .map((g): MobileSubscription | null => {
            const phoneAccountId = link.phoneIdByDesktopId.get(g.accountId)
            if (!phoneAccountId) return null
            return {
              key: `${phoneAccountId}|${g.senderEmail}`,
              accountId: phoneAccountId,
              senderEmail: g.senderEmail,
              senderName: g.senderName,
              count: g.count,
              latestAt: g.latestAt,
              // The desktop may list a plain http link; this device only ever opens https ones
              unsubscribeUrl: httpsUrlOnly(g.unsubscribeUrl),
              unsubscribeMailto: g.unsubscribeMailto,
              threadIds: g.threadIds.map((id) => phoneThreadId(phoneAccountId, id)),
              origin: 'desktop'
            }
          })
          .filter((g): g is MobileSubscription => g !== null)
      )
    } catch (err) {
      setDesktopError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [isDemoMode])

  useEffect(() => {
    void loadDesktop()
  }, [loadDesktop])

  const groups = useMemo(() => {
    const pairedIds = new Set(isDemoMode ? [] : accounts.filter((a) => a.provider === 'companion').map((a) => a.id))
    // The desktop holds all the mail of a paired account, so its count wins; this device counts the rest
    const local = groupLocalSubscriptions(threads).filter((g) => fromDesktop === null || !pairedIds.has(g.accountId))
    return [...local, ...(fromDesktop ?? [])]
      .filter((g) => !handled.has(g.key) && accountInScope(g.accountId, focusAccountId, scope))
      .sort((a, b) => b.count - a.count || b.latestAt - a.latestAt)
  }, [threads, accounts, fromDesktop, handled, focusAccountId, scope, isDemoMode])

  const inboxIds = (g: MobileSubscription): string[] =>
    g.threadIds.filter((id) => threads.find((t) => t.id === id)?.folderRole === 'inbox')

  const archiveAll = async (g: MobileSubscription, alsoUnsubscribe: boolean): Promise<void> => {
    setBusyKey(g.key)
    try {
      if (g.origin === 'desktop' && !isDemoMode) {
        const link = desktopLink()
        const account = link?.accounts.find((a) => a.id === g.accountId)
        if (!link || !account) throw new Error('Pair this device with EveryBox on your computer again.')
        const result = await actOnCompanionSubscription(link.channel, {
          kind: 'archive-all',
          desktopAccountId: companionDesktopAccountId(account),
          senderEmail: g.senderEmail
        })
        showToast(`${result.archived} from ${g.senderName} archived`)
        void triggerSync()
      } else {
        const ids = inboxIds(g)
        if (ids.length > 0) bulkThreadAction(ids, 'archive')
        else showToast(`Nothing from ${g.senderName} is in the Inbox`)
      }
      if (alsoUnsubscribe) setHandled((prev) => new Set(prev).add(g.key))
    } catch (err) {
      showToast(`Could not archive: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusyKey(null)
    }
  }

  const openUnsubscribe = async (g: MobileSubscription, archive: boolean): Promise<void> => {
    void Haptics.selectionAsync()
    const safeUrl = httpsUrlOnly(g.unsubscribeUrl)
    if (safeUrl) {
      try {
        await Linking.openURL(safeUrl)
      } catch {
        showToast('The unsubscribe page could not be opened.')
        return
      }
    } else if (g.unsubscribeMailto) {
      // Some lists only take an email; the message is put ready to send from the same account
      // Sent from the account the list writes to, or the sender would not recognize the address
      offerCompose({ accountId: g.accountId })
      router.push({
        pathname: '/compose',
        params: { to: g.unsubscribeMailto, subject: 'Unsubscribe', body: 'Please remove this address from your mailing list.' }
      })
    } else {
      showToast('The unsubscribe link is not secure and was not opened.')
      return
    }
    if (archive) await archiveAll(g, true)
    else setHandled((prev) => new Set(prev).add(g.key))
  }

  const confirmUnsubscribe = (g: MobileSubscription): void => {
    const how = httpsUrlOnly(g.unsubscribeUrl)
      ? "This opens the sender's unsubscribe page in your browser, where you confirm."
      : 'This sender only takes requests by email, so a message to them is put ready for you to send.'
    Alert.alert(`Unsubscribe from ${g.senderName}?`, how, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Unsubscribe', onPress: () => void openUnsubscribe(g, false) },
      { text: 'Unsubscribe and archive all', onPress: () => void openUnsubscribe(g, true) }
    ])
  }

  const confirmArchive = (g: MobileSubscription): void => {
    Alert.alert(
      `Archive everything from ${g.senderName}?`,
      'All of their mail in the Inbox moves to Archive. Nothing is deleted, and you stay subscribed.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Archive all', onPress: () => void archiveAll(g, false) }
      ]
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <ScreenHeader
        theme={theme}
        title="Subscriptions"
        subtitle={groups.length > 0 ? `${groups.length} mailing list${groups.length === 1 ? '' : 's'}` : undefined}
      />
      <ScrollView contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 32 }]}>
        <View style={styles.column}>
          {desktopError && (
            <Pressable
              onPress={() => void loadDesktop()}
              accessibilityRole="button"
              style={[styles.notice, { backgroundColor: theme.amberSoft, borderColor: theme.amber }]}
            >
              <Text style={[styles.noticeText, { color: theme.textPrimary }]}>
                EveryBox on your computer could not be reached, so lists for accounts synced through it may be
                incomplete. Tap to try again.
              </Text>
            </Pressable>
          )}
          {loading && groups.length === 0 && <ActivityIndicator color={theme.accent} style={{ marginTop: 40 }} />}
          {!loading && groups.length === 0 && (
            <View style={styles.empty}>
              <Newspaper size={40} color={theme.textMuted} strokeWidth={1.6} />
              <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No mailing lists found</Text>
              <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
                Newsletters and other lists that offer a way to unsubscribe show up here as their mail arrives.
              </Text>
            </View>
          )}
          {groups.map((g) => {
            const account = accounts.find((a) => a.id === g.accountId)
            const canUnsubscribe = Boolean(httpsUrlOnly(g.unsubscribeUrl) || g.unsubscribeMailto)
            const busy = busyKey === g.key
            return (
              <View key={g.key} style={[styles.card, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
                <View style={styles.cardHead}>
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={[styles.sender, { color: theme.textPrimary }]}>
                      {g.senderName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.meta, { color: theme.textMuted }]}>
                      {g.senderEmail}
                    </Text>
                  </View>
                  <View style={[styles.countPill, { backgroundColor: theme.accentSoft }]}>
                    <Text style={[styles.countText, { color: theme.accentText }]}>
                      {g.count} {g.count === 1 ? 'email' : 'emails'}
                    </Text>
                  </View>
                </View>
                <View style={styles.accountRow}>
                  {account && <AccountBadge icon={account.icon} color={account.color} size="xs" />}
                  <Text numberOfLines={1} style={[styles.meta, { color: theme.textMuted, flex: 1 }]}>
                    {account?.name ?? 'Account'} · latest {shortWhen(g.latestAt, Date.now())}
                  </Text>
                </View>
                <View style={styles.actions}>
                  <Pressable
                    onPress={() => confirmUnsubscribe(g)}
                    disabled={!canUnsubscribe || busy}
                    accessibilityRole="button"
                    accessibilityLabel={`Unsubscribe from ${g.senderName}`}
                    style={[styles.btn, { backgroundColor: theme.accentBtn, opacity: !canUnsubscribe || busy ? 0.5 : 1 }]}
                  >
                    <MailX size={16} color={theme.onPrimary} />
                    <Text style={[styles.btnText, { color: theme.onPrimary }]}>Unsubscribe</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => confirmArchive(g)}
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={`Archive all mail from ${g.senderName}`}
                    style={[styles.btn, styles.btnOutline, { borderColor: theme.borderStrong, opacity: busy ? 0.5 : 1 }]}
                  >
                    {busy ? <ActivityIndicator size="small" color={theme.textPrimary} /> : <Archive size={16} color={theme.textPrimary} />}
                    <Text style={[styles.btnText, { color: theme.textPrimary }]}>Archive all</Text>
                  </Pressable>
                </View>
              </View>
            )
          })}
        </View>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { padding: 16, alignItems: 'center' },
  column: { width: '100%', maxWidth: 760, gap: 10 },
  notice: { borderRadius: 11, borderWidth: 1, padding: 12 },
  noticeText: { fontSize: 13, lineHeight: 18 },
  empty: { alignItems: 'center', gap: 8, paddingTop: 56, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, fontWeight: '700' },
  emptyText: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  card: { borderRadius: 14, borderWidth: 1, padding: 14, gap: 8 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  sender: { fontSize: 15.5, fontWeight: '700' },
  meta: { fontSize: 12.5, marginTop: 1 },
  countPill: { borderRadius: 9, paddingHorizontal: 9, paddingVertical: 4 },
  countText: { fontSize: 12, fontWeight: '700' },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 2 },
  btn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7
  },
  btnOutline: { borderWidth: 1 },
  btnText: { fontSize: 14, fontWeight: '700' }
})
