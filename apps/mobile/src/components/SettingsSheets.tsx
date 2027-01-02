// Panels opened from Settings (and, for snippets, from the composer): reusable snippets, messages
// waiting to be sent later, senders whose pictures load without asking, and senders marked as spam or not spam.
import React, { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as Haptics from 'expo-haptics'
import { AlertTriangle, ChevronLeft, Clock, FileText, Paperclip, Plus, ShieldCheck, Trash2 } from 'lucide-react-native'
import { senderRuleMeaning, type EveryBoxThemeTokens, type SenderRule } from '@everybox/shared'
import { formatScheduleLabel, normalizeTrustedSender, snippetError, type Snippet } from '../data/composeLogic'
import { discardPickedFiles } from '../data/attachmentFiles'
import { cancelLocalScheduledSend, listAccounts, listLocalScheduledSends } from '../db/mobileDatabase'
import { cancelCompanionScheduled, listCompanionScheduled } from '../sync/companionClient'
import { getSenderRules, removeSenderRule, shareSenderRules } from '../sync/senderRules'
import { newSnippetId, useExtrasStore } from '../store/useExtrasStore'
import { useMobileStore } from '../store/useMobileStore'
import { SheetModal } from './calendar/SheetModal'

export const SnippetManagerSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
}> = ({ visible, theme, onClose }) => {
  const snippets = useExtrasStore((s) => s.snippets)
  const shared = useExtrasStore((s) => s.sharedWithDesktop)
  const ensureLoaded = useExtrasStore((s) => s.ensureLoaded)
  const saveSnippet = useExtrasStore((s) => s.saveSnippet)
  const deleteSnippet = useExtrasStore((s) => s.deleteSnippet)
  const [editing, setEditing] = useState<Snippet | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) return
    ensureLoaded()
    setEditing(null)
    setError(null)
    setBusy(false)
  }, [visible, ensureLoaded])

  const isNew = editing !== null && !snippets.some((s) => s.id === editing.id)
  const input = { borderColor: theme.borderStrong, backgroundColor: theme.bgMain, color: theme.textPrimary }

  const save = async (): Promise<void> => {
    if (!editing || busy) return
    const problem = snippetError(editing)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(null)
    const failed = await saveSnippet(editing)
    setBusy(false)
    if (failed) setError(failed)
    else {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      setEditing(null)
    }
  }

  const remove = (snippet: Snippet): void => {
    Alert.alert('Delete this snippet?', `"${snippet.title}" will be removed${shared ? ' here and on your computer' : ''}.`, [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          setBusy(true)
          void deleteSnippet(snippet.id).then((failed) => {
            setBusy(false)
            if (failed) setError(failed)
            else setEditing(null)
          })
        }
      }
    ])
  }

  return (
    <SheetModal
      visible={visible}
      title={editing ? (isNew ? 'New snippet' : 'Edit snippet') : 'Snippets'}
      theme={theme}
      onClose={onClose}
    >
      {editing ? (
        <>
          <Pressable
            onPress={() => {
              setEditing(null)
              setError(null)
            }}
            accessibilityRole="button"
            style={styles.backRow}
          >
            <ChevronLeft size={16} color={theme.accentText} />
            <Text style={[styles.backText, { color: theme.accentText }]}>All snippets</Text>
          </Pressable>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Name</Text>
          <TextInput
            value={editing.title}
            onChangeText={(title) => setEditing({ ...editing, title })}
            placeholder="For example: Thanks, will review"
            placeholderTextColor={theme.textMuted}
            accessibilityLabel="Snippet name"
            maxLength={120}
            style={[styles.input, input]}
          />
          <Text style={[styles.label, { color: theme.textSecondary }]}>Text it inserts</Text>
          <TextInput
            value={editing.body}
            onChangeText={(body) => setEditing({ ...editing, body })}
            placeholder="The text to drop into a message"
            placeholderTextColor={theme.textMuted}
            accessibilityLabel="Snippet text"
            multiline
            textAlignVertical="top"
            style={[styles.input, styles.bodyInput, input]}
          />
          {error && (
            <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
              {error}
            </Text>
          )}
          <Pressable
            onPress={() => void save()}
            disabled={busy}
            accessibilityRole="button"
            style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: busy ? 0.6 : 1 }]}
          >
            <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>{busy ? 'Saving…' : 'Save snippet'}</Text>
          </Pressable>
          {!isNew && (
            <Pressable onPress={() => remove(editing)} disabled={busy} accessibilityRole="button" style={styles.textBtn}>
              <Trash2 size={15} color={theme.danger} />
              <Text style={[styles.textBtnText, { color: theme.danger }]}>Delete snippet</Text>
            </Pressable>
          )}
        </>
      ) : (
        <>
          <Text style={[styles.lead, { color: theme.textSecondary }]}>
            Text you reuse, a tap away while you write.
            {shared ? ' These are the same snippets as in EveryBox on your computer.' : ''}
          </Text>
          {snippets.length === 0 ? (
            <View style={styles.emptyBox}>
              <FileText size={22} color={theme.textMuted} />
              <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No snippets yet</Text>
            </View>
          ) : (
            <View style={styles.list}>
              {snippets.map((s) => (
                <Pressable
                  key={s.id}
                  onPress={() => {
                    setError(null)
                    setEditing(s)
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${s.title}`}
                  style={({ pressed }) => [
                    styles.row,
                    { backgroundColor: pressed ? theme.accentSoft : theme.bgMain, borderColor: theme.borderSubtle }
                  ]}
                >
                  <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary }]}>
                    {s.title}
                  </Text>
                  <Text numberOfLines={2} style={[styles.rowSub, { color: theme.textMuted }]}>
                    {s.body.replace(/\s+/g, ' ').trim()}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
          {error && (
            <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
              {error}
            </Text>
          )}
          <Pressable
            onPress={() => setEditing({ id: newSnippetId(), title: '', shortcut: '', body: '' })}
            accessibilityRole="button"
            style={[styles.primaryBtn, styles.btnRow, { backgroundColor: theme.accentBtn }]}
          >
            <Plus size={17} color={theme.onPrimary} />
            <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>New snippet</Text>
          </Pressable>
        </>
      )}
    </SheetModal>
  )
}

interface WaitingMessage {
  key: string
  id: string
  accountId: string
  held: 'desktop' | 'device'
  to: string[]
  subject: string
  preview: string
  sendAt: number
  failed?: string
  attachmentCount: number
  files: Array<{ uri: string }>
}

export const ScheduledMessagesSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
}> = ({ visible, theme, onClose }) => {
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const accounts = useMobileStore((s) => s.accounts)
  const allFailedSends = useMobileStore((s) => s.failedSends)
  const failedSends = allFailedSends.filter((f) => accounts.some((a) => a.id === f.message.accountId))
  const retryFailedSend = useMobileStore((s) => s.retryFailedSend)
  const editFailedSend = useMobileStore((s) => s.editFailedSend)
  const deleteFailedSend = useMobileStore((s) => s.deleteFailedSend)
  const router = useRouter()
  const [items, setItems] = useState<WaitingMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    if (isDemoMode) {
      setItems([])
      return
    }
    setLoading(true)
    setNote(null)
    const found: WaitingMessage[] = []
    try {
      for (const s of listLocalScheduledSends()) {
        found.push({
          key: `device:${s.id}`,
          id: s.id,
          accountId: s.accountId,
          held: 'device',
          to: s.to,
          subject: s.subject,
          preview: s.preview,
          sendAt: s.sendAt,
          attachmentCount: s.attachments.length,
          files: s.attachments
        })
      }
      const stored = listAccounts()
      const companion = stored.filter((a) => a.isEnabled && a.provider === 'companion' && a.imapHost && a.username)
      if (companion.length > 0) {
        try {
          for (const s of await listCompanionScheduled(companion[0], companion)) {
            found.push({
              key: `desktop:${s.id}`,
              id: s.id,
              accountId: s.accountId,
              held: 'desktop',
              to: s.to,
              subject: s.subject,
              preview: s.preview,
              sendAt: s.sendAt,
              failed: s.status === 'failed' ? s.error || 'The last try did not go through.' : undefined,
              attachmentCount: s.attachmentCount,
              files: []
            })
          }
        } catch {
          setNote('Your computer could not be reached, so messages it is holding are not shown.')
        }
      }
    } finally {
      setItems(found.sort((a, b) => a.sendAt - b.sendAt))
      setLoading(false)
    }
  }, [isDemoMode])

  useEffect(() => {
    if (visible) void load()
  }, [visible, load])

  const cancel = (item: WaitingMessage): void => {
    Alert.alert('Cancel this message?', 'It will not be sent. The text is not kept as a draft.', [
      { text: 'Keep it', style: 'cancel' },
      {
        text: 'Cancel message',
        style: 'destructive',
        onPress: () => {
          setBusyKey(item.key)
          void (async () => {
            try {
              if (item.held === 'device') {
                if (!cancelLocalScheduledSend(item.id)) throw new Error('It has already been sent.')
                discardPickedFiles(item.files)
                const { useWorkflowStore } = await import('../store/useWorkflowStore')
                const scheduledHolds = useWorkflowStore
                  .getState()
                  .listDraftSchedulingHolds(`scheduled:${item.id}`, item.accountId)
                if (scheduledHolds.length > 0) {
                  await Promise.allSettled(
                    scheduledHolds.map((b) => useWorkflowStore.getState().releaseSchedulingHolds(b.id))
                  )
                }
              } else {
                const account = listAccounts().find((a) => a.id === item.accountId)
                if (!account) throw new Error('That account is no longer on this device.')
                await cancelCompanionScheduled(account, item.id)
                const { useWorkflowStore } = await import('../store/useWorkflowStore')
                void useWorkflowStore.getState().refreshFromDesktop()
                void useMobileStore.getState().triggerCalendarSync()
              }
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
            } catch (err) {
              setNote(`Could not cancel: ${err instanceof Error ? err.message : String(err)}`)
            } finally {
              setBusyKey(null)
              void load()
            }
          })()
        }
      }
    ])
  }

  const now = Date.now()
  return (
    <SheetModal visible={visible} title="Scheduled & unsent messages" theme={theme} onClose={onClose}>
      {failedSends.length > 0 && (
        <View style={styles.list}>
          {failedSends.map(({ id, message, reason, maybeSent }) => {
            const account = accounts.find((a) => a.id === message.accountId)
            const fileCount = (message.attachments?.length ?? 0) + (message.sourceDraft?.keepAttachments?.length ?? 0)
            const actions = [
              ...(maybeSent ? [] : [{ label: 'Try again', color: theme.accentText, onPress: () => retryFailedSend(id) }]),
              {
                label: 'Edit',
                color: theme.textPrimary,
                onPress: () => {
                  const params = editFailedSend(id)
                  if (!params) return
                  onClose()
                  router.push({ pathname: '/compose', params })
                }
              },
              {
                label: 'Delete',
                color: theme.danger,
                onPress: () =>
                  Alert.alert('Delete this message?', 'Its text and attached files are removed from this device.', [
                    { text: 'Keep it', style: 'cancel' },
                    { text: 'Delete', style: 'destructive', onPress: () => deleteFailedSend(id) }
                  ])
              }
            ]
            return (
              <View key={id} style={[styles.row, { backgroundColor: theme.bgMain, borderColor: theme.danger }]}>
                <View style={styles.rowHead}>
                  <AlertTriangle size={14} color={theme.danger} />
                  <Text style={[styles.rowWhen, { color: theme.danger }]}>{maybeSent ? 'May not have been sent' : 'Not sent'}</Text>
                  {fileCount > 0 && (
                    <View style={styles.rowAtt}>
                      <Paperclip size={12} color={theme.textMuted} />
                      <Text style={[styles.rowSub, { color: theme.textMuted }]}>{fileCount}</Text>
                    </View>
                  )}
                </View>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary }]}>
                  {message.subject || '(No subject)'}
                </Text>
                <Text numberOfLines={2} style={[styles.rowSub, { color: theme.textSecondary }]}>
                  To {[...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].join(', ')}
                  {account ? ` · from ${account.name}` : ''}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textPrimary }]}>{reason}</Text>
                <View style={styles.actionRow}>
                  {actions.map((action) => (
                    <Pressable
                      key={action.label}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        action.onPress()
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${action.label}: ${message.subject || 'message'}`}
                      style={[styles.cancelBtn, { flex: 1, borderColor: theme.borderStrong }]}
                    >
                      <Text style={[styles.cancelText, { color: action.color }]}>{action.label}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )
          })}
        </View>
      )}
      {items.length === 0 && failedSends.length > 0 ? null : loading && items.length === 0 ? (
        <View style={styles.emptyBox}>
          <ActivityIndicator color={theme.accentText} />
        </View>
      ) : items.length === 0 ? (
        <View style={styles.emptyBox}>
          <Clock size={22} color={theme.textMuted} />
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>Nothing waiting to send</Text>
          <Text style={[styles.lead, { color: theme.textSecondary, textAlign: 'center' }]}>
            To send a message later, tap the clock while you write it.
          </Text>
        </View>
      ) : (
        <View style={styles.list}>
          {items.map((item) => {
            const account = accounts.find((a) => a.id === item.accountId)
            return (
              <View key={item.key} style={[styles.row, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
                <View style={styles.rowHead}>
                  <Clock size={14} color={item.failed ? theme.danger : theme.accentText} />
                  <Text style={[styles.rowWhen, { color: item.failed ? theme.danger : theme.accentText }]}>
                    {item.failed ? 'Did not send' : formatScheduleLabel(item.sendAt, now)}
                  </Text>
                  {item.attachmentCount > 0 && (
                    <View style={styles.rowAtt}>
                      <Paperclip size={12} color={theme.textMuted} />
                      <Text style={[styles.rowSub, { color: theme.textMuted }]}>{item.attachmentCount}</Text>
                    </View>
                  )}
                </View>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary }]}>
                  {item.subject || '(No subject)'}
                </Text>
                <Text numberOfLines={1} style={[styles.rowSub, { color: theme.textSecondary }]}>
                  To {item.to.join(', ') || 'no one'}
                  {account ? ` · from ${account.name}` : ''}
                </Text>
                {Boolean(item.failed) && (
                  <Text style={[styles.rowSub, { color: theme.danger }]}>{item.failed}</Text>
                )}
                <Text style={[styles.rowSub, { color: theme.textMuted }]}>
                  {item.held === 'desktop' ? 'Held by EveryBox on your computer' : 'Held on this device'}
                </Text>
                <Pressable
                  onPress={() => cancel(item)}
                  disabled={busyKey !== null}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel scheduled message ${item.subject || ''}`}
                  style={[styles.cancelBtn, { borderColor: theme.borderStrong, opacity: busyKey ? 0.6 : 1 }]}
                >
                  <Text style={[styles.cancelText, { color: theme.danger }]}>
                    {busyKey === item.key ? 'Cancelling…' : 'Cancel message'}
                  </Text>
                </Pressable>
              </View>
            )
          })}
        </View>
      )}
      {note && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.textSecondary }]}>
          {note}
        </Text>
      )}
    </SheetModal>
  )
}

export const SpamSendersSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
}> = ({ visible, theme, onClose }) => {
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const desktop = useMobileStore((s) => s.accounts.find((a) => a.isEnabled && a.provider === 'companion'))
  const [rules, setRules] = useState<SenderRule[]>([])

  const share = (): void => {
    if (!desktop) return
    // Away or older: the list on this device still applies, and is told at a later sync
    void shareSenderRules(desktop)
      .then(() => setRules(getSenderRules()))
      .catch(() => undefined)
  }
  useEffect(() => {
    if (!visible || isDemoMode) return
    setRules(getSenderRules())
    share()
  }, [visible, isDemoMode])

  return (
    <SheetModal visible={visible} title="Spam senders" theme={theme} onClose={onClose}>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        New mail from these senders is sorted in all your accounts. Removing one leaves mail that was already moved where
        it is.{desktop ? ' This list is shared with EveryBox on your computer.' : ''}
      </Text>
      {rules.length === 0 ? (
        <View style={styles.emptyBox}>
          <ShieldCheck size={22} color={theme.textMuted} />
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No senders yet</Text>
          <Text style={[styles.lead, { color: theme.textSecondary, textAlign: 'center' }]}>
            Open a message and choose Spam, or Not spam on one in Junk.
          </Text>
        </View>
      ) : (
        <View style={styles.list}>
          {[...rules].reverse().map((rule) => (
            <View key={rule.sender} style={[styles.senderRow, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary }]}>
                  {rule.sender}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textSecondary }]}>{senderRuleMeaning(rule)}</Text>
              </View>
              <Pressable
                onPress={() => {
                  setRules(removeSenderRule(rule.sender))
                  share()
                }}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${rule.sender} from spam senders`}
                hitSlop={8}
                style={styles.senderRemove}
              >
                <Trash2 size={16} color={theme.textSecondary} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </SheetModal>
  )
}

export const TrustedSendersSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  onClose: () => void
}> = ({ visible, theme, onClose }) => {
  const blockRemoteImages = useExtrasStore((s) => s.blockRemoteImages)
  const setBlockRemoteImages = useExtrasStore((s) => s.setBlockRemoteImages)
  const senders = useExtrasStore((s) => s.trustedImageSenders)
  const shared = useExtrasStore((s) => s.sharedWithDesktop)
  const ensureLoaded = useExtrasStore((s) => s.ensureLoaded)
  const refresh = useExtrasStore((s) => s.refreshFromDesktop)
  const trust = useExtrasStore((s) => s.trustImageSender)
  const untrust = useExtrasStore((s) => s.untrustImageSender)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) return
    ensureLoaded()
    void refresh()
    setText('')
    setError(null)
  }, [visible, ensureLoaded, refresh])

  const add = (): void => {
    const clean = normalizeTrustedSender(text)
    if (!clean) {
      setError('Enter an email address, or a domain such as example.com.')
      return
    }
    trust(clean)
    setText('')
    setError(null)
  }

  return (
    <SheetModal visible={visible} title="Images & trusted senders" theme={theme} onClose={onClose}>
      <View style={[styles.policyRow, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>Load images automatically</Text>
          <Text style={[styles.rowSub, { color: theme.textSecondary }]}>
            {!blockRemoteImages
              ? 'Remote images load in every email.'
              : 'Remote images stay hidden unless the sender is trusted below.'}
          </Text>
        </View>
        <Switch
          value={!blockRemoteImages}
          onValueChange={(val) => {
            void Haptics.selectionAsync()
            setBlockRemoteImages(!val)
          }}
          accessibilityLabel="Load images automatically"
          trackColor={{ false: theme.borderStrong, true: theme.accent }}
          thumbColor="#ffffff"
        />
      </View>
      <Text style={[styles.lead, { color: theme.textSecondary }]}>
        {!blockRemoteImages
          ? 'All remote images are currently shown automatically. You can still maintain a trusted sender list below in case you turn image blocking back on.'
          : 'Pictures in a message are hidden until you ask for them, because loading one tells the sender you opened it. Senders listed here load theirs straight away, as long as your mail server confirms the message is really from them.'}
        {shared ? ' These settings are shared with EveryBox on your computer.' : ''}
      </Text>
      <View style={styles.addRow}>
        <TextInput
          value={text}
          onChangeText={(v) => {
            setText(v)
            setError(null)
          }}
          onSubmitEditing={add}
          placeholder="name@example.com or example.com"
          placeholderTextColor={theme.textMuted}
          accessibilityLabel="Sender to trust"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          style={[
            styles.input,
            styles.addInput,
            { borderColor: theme.borderStrong, backgroundColor: theme.bgMain, color: theme.textPrimary }
          ]}
        />
        <Pressable
          onPress={add}
          accessibilityRole="button"
          accessibilityLabel="Add sender"
          style={[styles.addBtn, { backgroundColor: theme.accentBtn }]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>Add</Text>
        </Pressable>
      </View>
      {error && (
        <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
          {error}
        </Text>
      )}
      {senders.length === 0 ? (
        <View style={styles.emptyBox}>
          <ShieldCheck size={22} color={theme.textMuted} />
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No trusted senders</Text>
          <Text style={[styles.lead, { color: theme.textSecondary, textAlign: 'center' }]}>
            Open a message with hidden pictures and choose "Always load from this sender".
          </Text>
        </View>
      ) : (
        <View style={styles.list}>
          {senders.map((sender) => (
            <View key={sender} style={[styles.senderRow, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
              <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary, flex: 1 }]}>
                {sender}
              </Text>
              <Pressable
                onPress={() => untrust(sender)}
                accessibilityRole="button"
                accessibilityLabel={`Stop loading pictures from ${sender}`}
                hitSlop={8}
                style={styles.senderRemove}
              >
                <Trash2 size={16} color={theme.textSecondary} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  lead: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 12, fontWeight: '600' },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14.5, minHeight: 46 },
  bodyInput: { minHeight: 140 },
  error: { fontSize: 12.5, fontWeight: '600', lineHeight: 17 },
  primaryBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  btnRow: { flexDirection: 'row', gap: 8 },
  primaryBtnText: { fontSize: 15, fontWeight: '700' },
  textBtn: { minHeight: 44, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center' },
  textBtnText: { fontSize: 14, fontWeight: '600' },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 36, alignSelf: 'flex-start' },
  backText: { fontSize: 13.5, fontWeight: '600' },
  list: { gap: 8 },
  row: { paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, gap: 3 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowWhen: { fontSize: 12.5, fontWeight: '700', flex: 1 },
  rowAtt: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  rowTitle: { fontSize: 14.5, fontWeight: '600' },
  rowSub: { fontSize: 12.5, lineHeight: 17 },
  cancelBtn: {
    marginTop: 6,
    minHeight: 40,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  actionRow: { flexDirection: 'row', gap: 8 },
  cancelText: { fontSize: 13.5, fontWeight: '700' },
  emptyBox: { alignItems: 'center', gap: 6, paddingVertical: 18 },
  emptyTitle: { fontSize: 15, fontWeight: '700' },
  addRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  addInput: { flex: 1 },
  addBtn: { minHeight: 46, paddingHorizontal: 18, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  policyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1
  },
  senderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
    paddingRight: 4,
    minHeight: 48,
    borderRadius: 10,
    borderWidth: 1
  },
  senderRemove: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }
})
