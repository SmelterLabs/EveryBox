import React, { useMemo } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as Haptics from 'expo-haptics'
import { Plus } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../store/useMobileStore'
import { AccountBadge } from './AccountBadge'
import { useAccountScope } from '../store/useWorkflowStore'

interface FocusPillStripProps {
  showUnreadCounts?: boolean
}

export const FocusPillStrip: React.FC<FocusPillStripProps> = React.memo(({ showUnreadCounts = true }) => {
  const router = useRouter()
  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const allAccounts = useMobileStore((s) => s.accounts)
  // A saved workspace narrows the strip to its own accounts
  const accountScope = useAccountScope()
  const accounts = useMemo(
    () => (accountScope ? allAccounts.filter((a) => accountScope.includes(a.id)) : allAccounts),
    [allAccounts, accountScope]
  )
  const threads = useMobileStore((s) => s.threads)
  const unreadCountsByAccount = useMobileStore((s) => s.unreadCountsByAccount)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const selectFocusAccount = useMobileStore((s) => s.selectFocusAccount)

  const theme = getThemeTokens(themeId)
  const { totalUnread, unreadByAccount } = useMemo(() => {
    const byAcc = new Map<string, number>()
    if (isDemoMode) {
      let total = 0
      for (const t of threads) {
        if (t.folderRole === 'inbox' && !t.isRead && (!accountScope || accountScope.includes(t.accountId))) {
          total += 1
          byAcc.set(t.accountId, (byAcc.get(t.accountId) ?? 0) + 1)
        }
      }
      return { totalUnread: total, unreadByAccount: byAcc }
    }
    let total = 0
    for (const acc of accounts) {
      const cnt = unreadCountsByAccount[acc.id] ?? 0
      byAcc.set(acc.id, cnt)
      total += cnt
    }
    return { totalUnread: total, unreadByAccount: byAcc }
  }, [isDemoMode, threads, accounts, unreadCountsByAccount, accountScope])

  const handlePress = (id: string | 'all') => {
    void Haptics.selectionAsync()
    selectFocusAccount(id)
  }

  return (
    <View
      style={[
        styles.wrapper,
        {
          backgroundColor: theme.bgMain,
          borderBottomColor: theme.borderSubtle
        }
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        <Pressable
          onPress={() => handlePress('all')}
          accessibilityRole="tab"
          accessibilityState={{ selected: focusAccountId === 'all' }}
          accessibilityLabel={`All accounts, ${totalUnread} unread`}
          style={styles.touchWrapper}
        >
          <View
            style={[
              styles.pill,
              {
                backgroundColor: focusAccountId === 'all' ? theme.bgSelected : theme.bgElevated,
                borderColor: focusAccountId === 'all' ? theme.accent : theme.borderSubtle
              }
            ]}
          >
            <Text
              style={[
                styles.pillLabel,
                { color: focusAccountId === 'all' ? theme.textPrimary : theme.textSecondary }
              ]}
            >
              All
            </Text>
            {showUnreadCounts && (
              <Text
                style={[
                  styles.pillCount,
                  { color: focusAccountId === 'all' ? theme.accentText : theme.textMuted }
                ]}
              >
                {totalUnread}
              </Text>
            )}
          </View>
        </Pressable>

        {accounts.map((acc) => {
          const unread = unreadByAccount.get(acc.id) ?? 0
          const active = focusAccountId === acc.id
          return (
            <Pressable
              key={acc.id}
              onPress={() => handlePress(acc.id)}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${acc.name} account, ${unread} unread, tap to solo`}
              style={styles.touchWrapper}
            >
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: active ? theme.bgSelected : theme.bgElevated,
                    borderColor: active ? acc.color : theme.borderSubtle
                  }
                ]}
              >
                <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.pillLabel,
                    { color: active ? theme.textPrimary : theme.textSecondary }
                  ]}
                >
                  {acc.name}
                </Text>
                {showUnreadCounts && unread > 0 && (
                  <Text
                    style={[
                      styles.pillCount,
                      { color: active ? theme.accentText : theme.textMuted }
                    ]}
                  >
                    {unread}
                  </Text>
                )}
              </View>
            </Pressable>
          )
        })}

        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            router.push('/add-account')
          }}
          accessibilityRole="button"
          accessibilityLabel="Add another email account"
          style={styles.touchWrapper}
        >
          <View
            style={[
              styles.pill,
              {
                backgroundColor: theme.bgElevated,
                borderColor: theme.borderSubtle,
                paddingHorizontal: 10
              }
            ]}
          >
            <Plus size={14} color={theme.textSecondary} strokeWidth={2.4} />
            <Text style={[styles.pillLabel, { color: theme.textSecondary }]}>Add</Text>
          </View>
        </Pressable>
      </ScrollView>
    </View>
  )
})

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: 1
  },
  scrollContent: {
    paddingHorizontal: 12,
    paddingVertical: 2,
    gap: 8,
    alignItems: 'center'
  },
  touchWrapper: {
    minHeight: 48,
    justifyContent: 'center'
  },
  pill: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  pillLabel: {
    fontSize: 13,
    fontWeight: '600'
  },
  pillCount: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  }
})
