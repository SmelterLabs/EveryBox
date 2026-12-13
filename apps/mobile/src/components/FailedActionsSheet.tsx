import React, { useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { AlertCircle, CheckCircle2, RotateCcw, Trash2, X } from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import type { MobileThreadItem } from '../data/demoData'
import type { OfflineQueueItem } from '../db/mobileDatabase'
import { useMobileStore } from '../store/useMobileStore'

export interface FailedActionSummary {
  actionLabel: string
  detailLabel: string
  errorText: string
}

export function describeFailedQueueItem(
  item: OfflineQueueItem,
  threads: MobileThreadItem[]
): FailedActionSummary {
  let payload: Record<string, unknown> = {}
  try {
    payload = JSON.parse(item.payloadJson) as Record<string, unknown>
  } catch {
    payload = {}
  }

  let actionLabel = 'Action'
  switch (item.action) {
    case 'send':
      actionLabel = 'Send'
      break
    case 'archive':
      actionLabel = 'Archive'
      break
    case 'unarchive':
      actionLabel = 'Move to Inbox'
      break
    case 'trash':
      actionLabel = 'Trash'
      break
    case 'delete':
      actionLabel = 'Delete'
      break
    case 'read':
      actionLabel = 'Mark read'
      break
    case 'unread':
      actionLabel = 'Mark unread'
      break
    case 'star':
      actionLabel = 'Star'
      break
    case 'unstar':
      actionLabel = 'Remove star'
      break
    case 'move': {
      const folderName =
        typeof payload.targetFolderName === 'string' && payload.targetFolderName.trim()
          ? payload.targetFolderName.trim()
          : 'folder'
      actionLabel = `Move to ${folderName}`
      break
    }
  }

  let detailLabel = ''
  if (item.action === 'send') {
    const subject = typeof payload.subject === 'string' ? payload.subject.trim() : ''
    const toArr = Array.isArray(payload.to) ? payload.to.map(String).filter(Boolean) : []
    if (subject && toArr.length > 0) {
      detailLabel = `${subject} · ${toArr[0]}`
    } else if (subject) {
      detailLabel = subject
    } else if (toArr.length > 0) {
      detailLabel = `To ${toArr.join(', ')}`
    } else {
      detailLabel = 'Queued email'
    }
  } else {
    const payloadSubject = typeof payload.subject === 'string' ? payload.subject.trim() : ''
    const thread = threads.find((t) => t.id === item.entityId)
    detailLabel = payloadSubject || thread?.subject || 'Conversation'
  }

  return {
    actionLabel,
    detailLabel,
    errorText: item.lastError?.trim() || 'Could not complete on server'
  }
}

interface FailedActionsSheetProps {
  visible: boolean
  onClose: () => void
}

export function FailedActionsSheet({ visible, onClose }: FailedActionsSheetProps) {
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const accounts = useMobileStore((s) => s.accounts)
  const threads = useMobileStore((s) => s.threads)
  const failedQueueItems = useMobileStore((s) => s.failedQueueItems)
  const retryFailedAction = useMobileStore((s) => s.retryFailedAction)
  const discardFailedAction = useMobileStore((s) => s.discardFailedAction)

  const [retryingId, setRetryingId] = useState<string | null>(null)
  const theme = getThemeTokens(themeId)

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  )

  const handleRetry = async (queueId: string) => {
    if (retryingId) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setRetryingId(queueId)
    try {
      await retryFailedAction(queueId)
    } finally {
      setRetryingId(null)
    }
  }

  const handleDiscard = (queueId: string) => {
    void Haptics.selectionAsync()
    discardFailedAction(queueId)
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable
          style={[
            styles.sheet,
            {
              backgroundColor: theme.bgElevated,
              borderColor: theme.borderStrong,
              paddingBottom: Math.max(20, insets.bottom + 14)
            }
          ]}
          onPress={(e) => e.stopPropagation()}
        >
          <View style={styles.handleWrap}>
            <View style={[styles.handle, { backgroundColor: theme.borderStrong }]} />
          </View>

          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <AlertCircle size={19} color={theme.danger} strokeWidth={2.2} />
              <Text style={[styles.title, { color: theme.textPrimary }]}>
                Failed Actions
              </Text>
              {failedQueueItems.length > 0 && (
                <View style={[styles.countPill, { backgroundColor: theme.dangerSoft }]}>
                  <Text style={[styles.countText, { color: theme.danger }]}>
                    {failedQueueItems.length}
                  </Text>
                </View>
              )}
            </View>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close failed actions"
              style={styles.closeBtn}
            >
              <X size={20} color={theme.textSecondary} strokeWidth={2.2} />
            </Pressable>
          </View>

          {failedQueueItems.length === 0 ? (
            <View style={styles.emptyWrap}>
              <CheckCircle2 size={28} color={theme.success} strokeWidth={2} />
              <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>
                No failed actions
              </Text>
              <Text style={[styles.emptySub, { color: theme.textMuted }]}>
                All queued sends and folder changes have been synced.
              </Text>
            </View>
          ) : (
            <ScrollView
              style={styles.list}
              contentContainerStyle={styles.listContent}
              showsVerticalScrollIndicator={false}
            >
              {failedQueueItems.map((item) => {
                const account = accountById.get(item.accountId)
                const summary = describeFailedQueueItem(item, threads)
                const isRetrying = retryingId === item.id
                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      {
                        backgroundColor: theme.bgMain,
                        borderColor: theme.borderSubtle
                      }
                    ]}
                  >
                    <View style={styles.cardTop}>
                      <View style={styles.accountRow}>
                        <View
                          style={[
                            styles.accountDot,
                            { backgroundColor: account?.color || theme.accent }
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          style={[styles.accountName, { color: theme.textSecondary }]}
                        >
                          {account?.name || 'Account'}
                        </Text>
                      </View>
                      <View style={[styles.actionTag, { backgroundColor: theme.dangerSoft }]}>
                        <Text style={[styles.actionTagText, { color: theme.danger }]}>
                          {summary.actionLabel}
                        </Text>
                      </View>
                    </View>

                    <Text
                      numberOfLines={1}
                      style={[styles.subjectText, { color: theme.textPrimary }]}
                    >
                      {summary.detailLabel}
                    </Text>

                    <Text
                      numberOfLines={2}
                      style={[styles.errorText, { color: theme.danger }]}
                    >
                      {summary.errorText}
                    </Text>

                    <View style={styles.btnRow}>
                      <Pressable
                        onPress={() => void handleRetry(item.id)}
                        disabled={Boolean(retryingId)}
                        accessibilityRole="button"
                        accessibilityLabel={`Retry ${summary.actionLabel}`}
                        style={[
                          styles.actionBtn,
                          {
                            backgroundColor: theme.accentSoft,
                            borderColor: theme.accent,
                            opacity: retryingId && !isRetrying ? 0.55 : 1
                          }
                        ]}
                      >
                        {isRetrying ? (
                          <ActivityIndicator size="small" color={theme.accentText} />
                        ) : (
                          <RotateCcw size={15} color={theme.accentText} strokeWidth={2.2} />
                        )}
                        <Text style={[styles.actionBtnText, { color: theme.accentText }]}>
                          Retry
                        </Text>
                      </Pressable>

                      <Pressable
                        onPress={() => handleDiscard(item.id)}
                        disabled={isRetrying}
                        accessibilityRole="button"
                        accessibilityLabel={`Discard ${summary.actionLabel}`}
                        style={[
                          styles.actionBtn,
                          {
                            backgroundColor: theme.bgElevated,
                            borderColor: theme.borderStrong,
                            opacity: isRetrying ? 0.55 : 1
                          }
                        ]}
                      >
                        <Trash2 size={15} color={theme.textSecondary} strokeWidth={2.1} />
                        <Text style={[styles.actionBtnText, { color: theme.textSecondary }]}>
                          Discard
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )
              })}
            </ScrollView>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end'
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    paddingHorizontal: 16,
    maxHeight: '82%'
  },
  handleWrap: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 4
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 999
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  title: {
    fontSize: 17,
    fontWeight: '700'
  },
  countPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999
  },
  countText: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  },
  closeBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: -8
  },
  emptyWrap: {
    alignItems: 'center',
    paddingVertical: 32,
    paddingHorizontal: 16,
    gap: 8
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700'
  },
  emptySub: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19
  },
  list: {
    flexGrow: 0
  },
  listContent: {
    gap: 10,
    paddingBottom: 8
  },
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
    gap: 6
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0
  },
  accountDot: {
    width: 8,
    height: 8,
    borderRadius: 999
  },
  accountName: {
    fontSize: 12.5,
    fontWeight: '600',
    flexShrink: 1
  },
  actionTag: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6
  },
  actionTagText: {
    fontSize: 11.5,
    fontWeight: '700'
  },
  subjectText: {
    fontSize: 14.5,
    fontWeight: '700'
  },
  errorText: {
    fontSize: 12.5,
    lineHeight: 18
  },
  btnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 6
  },
  actionBtn: {
    flex: 1,
    minHeight: 48,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingHorizontal: 12
  },
  actionBtnText: {
    fontSize: 13.5,
    fontWeight: '700'
  }
})
