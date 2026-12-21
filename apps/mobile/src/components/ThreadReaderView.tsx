import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  AlarmClock,
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronRight,
  Copy,
  FileEdit,
  FolderInput,
  Forward,
  Inbox,
  Mail,
  MailMinus,
  Paperclip,
  Reply,
  ReplyAll,
  Send,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X
} from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { draftThreadReplyAi, summarizeThreadAi } from '../ai/mobileAi'
import { listAccounts, loadThreadMessages, updateMessageBodyHtml } from '../db/mobileDatabase'
import { companionResolveInlineImages } from '../sync/companionClient'
import { useMobileStore } from '../store/useMobileStore'
import type { MobileThreadItem, VoiceToneKey } from '../data/demoData'
import { findDraftMessage } from '../data/composeLogic'
import { messageFolderPill } from '../data/folderLogic'
import { AccountBadge } from './AccountBadge'
import { FoundEventCard, InviteCard } from './InviteCard'
import { linkToOpen } from './emailDocument'
import { MessageFolderPill } from './MessageFolderPill'
import { MoveToFolderSheet } from './MoveToFolderSheet'
import { ReminderSheet, SnoozeSheet } from './WorkflowSheets'
import { useWorkflowStore } from '../store/useWorkflowStore'
import { SandboxedEmailView } from './SandboxedEmailView'
import { AttachmentChip } from './AttachmentChip'
import { canDownloadAttachments } from '../data/attachmentFiles'

const VOICE_OPTIONS: { key: VoiceToneKey; label: string }[] = [
  { key: 'colleague', label: 'Colleague' },
  { key: 'executive', label: 'Executive' },
  { key: 'personal', label: 'Warm' }
]

function formatReplySubject(subject: string): string {
  const trimmed = (subject || '').trim()
  if (!trimmed) return 'Re: (No subject)'
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`
}

function formatForwardSubject(subject: string): string {
  const trimmed = (subject || '').trim()
  if (!trimmed) return 'Fwd: (No subject)'
  return /^(?:fwd|fw):/i.test(trimmed) ? trimmed : `Fwd: ${trimmed}`
}

function parseSafeUnsubscribeUrl(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null
  const candidates: string[] = []
  const bracketMatches = raw.match(/<([^>]+)>/g)
  if (bracketMatches && bracketMatches.length > 0) {
    for (const m of bracketMatches) {
      candidates.push(m.slice(1, -1).trim())
    }
  } else {
    for (const part of raw.split(',')) {
      candidates.push(part.trim())
    }
  }

  let mailtoFallback: string | null = null
  for (const c of candidates) {
    const normalized = /^https:\/\/[^/]+$/i.test(c) ? `${c}/` : c
    const safe = linkToOpen(normalized)
    if (!safe) continue
    if (safe.startsWith('https://')) return safe
    if (safe.startsWith('mailto:') && !mailtoFallback) mailtoFallback = safe
  }
  return mailtoFallback
}

function buildQuotedBody(msg: MobileThreadItem['messages'][number] | undefined): string {
  if (!msg) return ''
  const header = `On ${msg.dateLabel} at ${msg.timeLabel}, ${msg.fromName} <${msg.fromEmail}> wrote:`
  const quoted = (msg.body || msg.snippet || '')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  return `\n\n${header}\n${quoted}`
}

function buildForwardedBody(
  subject: string,
  msg: MobileThreadItem['messages'][number] | undefined
): string {
  if (!msg) return ''
  const toLine =
    msg.toAddresses && msg.toAddresses.length > 0
      ? msg.toAddresses.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ')
      : msg.toLabel
  return [
    '',
    '',
    '---------- Forwarded message ----------',
    `From: ${msg.fromName} <${msg.fromEmail}>`,
    `Date: ${msg.dateLabel}, ${msg.timeLabel}`,
    `Subject: ${subject}`,
    `To: ${toLine}`,
    '',
    msg.body || msg.snippet || ''
  ].join('\n')
}

export interface ThreadReaderViewProps {
  threadId: string | undefined
  /**
   * Set when the reader is a pane beside the thread list (tablet layouts): leaving the conversation
   * clears the pane instead of going back a screen.
   */
  onClose?: () => void
  /**
   * Called when an action inside the embedded reader removes the thread from the current list
   * (trash, permanent delete, archive, restore, snooze, or move), so the tablet pane can advance
   * directly to the next email instead of closing to an empty pane.
   */
  onThreadRemoved?: (threadId: string) => void
  /**
   * Whether opening the conversation automatically marks it read. Defaults to true;
   * set false in unread-only tablet views so auto-selecting the top email does not cascade-read the list.
   */
  autoMarkRead?: boolean
  /** True when opened from a list that spans folders (Search, Brief): the Inbox is then the reference folder. */
  spansFolders?: boolean
}

/**
 * The conversation reader. It is the whole `/thread/[id]` screen on a phone and the right-hand
 * pane of the two- and three-pane tablet layouts.
 */
export function ThreadReaderView({
  threadId: id,
  onClose,
  onThreadRemoved,
  autoMarkRead = true,
  spansFolders = false
}: ThreadReaderViewProps) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const embedded = Boolean(onClose)
  const close = (): void => {
    if (onClose) onClose()
    else router.back()
  }
  const closeAfterRemoval = (removedId: string): void => {
    if (onThreadRemoved) onThreadRemoved(removedId)
    else close()
  }

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const aiConfig = useMobileStore((s) => s.aiConfig)
  const thread = useMobileStore((s) => s.threads.find((t) => t.id === id))
  const markThreadRead = useMobileStore((s) => s.markThreadRead)
  const toggleStarThread = useMobileStore((s) => s.toggleStarThread)
  const archiveThread = useMobileStore((s) => s.archiveThread)
  const unarchiveThread = useMobileStore((s) => s.unarchiveThread)
  const trashThread = useMobileStore((s) => s.trashThread)
  const deleteThreadPermanently = useMobileStore((s) => s.deleteThreadPermanently)
  const sendReplyWithUndo = useMobileStore((s) => s.sendReplyWithUndo)
  const sendComposedEmailWithUndo = useMobileStore((s) => s.sendComposedEmailWithUndo)
  const showToast = useMobileStore((s) => s.showToast)
  const activeFolder = useMobileStore((s) => s.activeFolder)
  const openFolderName = useMobileStore((s) => s.openFolder?.name ?? null)
  // Bumped when an invite is answered or a found meeting is added, so the stored messages are read again
  const inviteRevision = useMobileStore((s) => s.inviteRevision)
  // Gmail calls its junk folder Spam; other services, and accounts synced through the desktop, say Junk
  const accountProvider = useMobileStore((s) => s.accounts.find((a) => a.id === thread?.accountId)?.provider)

  const theme = getThemeTokens(themeId)
  const [moveOpen, setMoveOpen] = useState(false)
  const [snoozeOpen, setSnoozeOpen] = useState(false)
  const [remindOpen, setRemindOpen] = useState(false)
  const [inlineRevision, setInlineRevision] = useState(0)
  const hasReminder = useWorkflowStore((st) => st.reminders.some((r) => r.threadId === id))

  // Lazy-load this thread's messages/HTML from SQLite on demand instead of holding every body in Zustand
  const dbMessages = useMemo(() => {
    if (!thread || isDemoMode) return []
    try {
      return loadThreadMessages(thread.id)
    } catch {
      return []
    }
  }, [
    thread?.id,
    thread?.messageCount,
    thread?.lastMessageAt,
    thread?.folderRole,
    thread?.folderName,
    isDemoMode,
    inviteRevision,
    inlineRevision
  ])

  // Resolve inline `cid:` images from Desktop on demand when viewing a companion-synced thread
  const cidRequestedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!thread || isDemoMode || accountProvider !== 'companion') return
    if (cidRequestedRef.current.has(thread.id)) return
    const hasUnresolvedCid = dbMessages.some((m) => Boolean(m.bodyHtml && /cid:/i.test(m.bodyHtml)))
    if (!hasUnresolvedCid) return
    const account = listAccounts().find((a) => a.id === thread.accountId && a.provider === 'companion')
    if (!account) return
    const sep = thread.id.indexOf('::')
    const desktopThreadId = sep >= 0 ? thread.id.slice(sep + 2) : thread.id
    if (!desktopThreadId) return
    cidRequestedRef.current.add(thread.id)
    let cancelled = false
    void companionResolveInlineImages(account, desktopThreadId)
      .then((resolved) => {
        if (cancelled || resolved.length === 0) return
        let changed = false
        for (const item of resolved) {
          if (!item.bodyHtml) continue
          const match = dbMessages.find((m) => m.id === `${account.id}|${item.id}` || m.id === item.id)
          if (match && match.bodyHtml !== item.bodyHtml) {
            updateMessageBodyHtml(match.id, item.bodyHtml)
            changed = true
          }
        }
        if (changed) setInlineRevision((n) => n + 1)
      })
      .catch(() => {
        // Allow retry next time this thread is opened if Desktop was momentarily unreachable
        cidRequestedRef.current.delete(thread.id)
      })
    return () => {
      cancelled = true
    }
  }, [thread?.id, thread?.accountId, isDemoMode, accountProvider, dbMessages])

  const messages = useMemo(() => {
    if (!thread) return []
    if (isDemoMode) return thread.messages
    if (thread.messages.length === 0) return dbMessages
    const seen = new Set(dbMessages.map((m) => m.id))
    const optimistic = thread.messages.filter((m) => !seen.has(m.id))
    return optimistic.length > 0 ? [...dbMessages, ...optimistic] : dbMessages
  }, [thread, dbMessages, isDemoMode])

  const hydratedThread = useMemo(
    () => (thread ? { ...thread, messages } : undefined),
    [thread, messages]
  )

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [expandedDetailsIds, setExpandedDetailsIds] = useState<Record<string, boolean>>({})
  const [voice, setVoice] = useState<VoiceToneKey>('colleague')
  const [draftText, setDraftText] = useState(thread?.aiDrafts?.colleague ?? '')
  const [quickReply, setQuickReply] = useState('')
  const [aiSummary, setAiSummary] = useState<string | null>(null)
  const [aiBusy, setAiBusy] = useState(false)

  // Auto-mark thread read once when opened (covers Brief, Search, and Push Notifications)
  const autoMarkedReadRef = useRef<string | null>(null)
  useEffect(() => {
    if (!thread || !autoMarkRead) return
    if (autoMarkedReadRef.current !== thread.id) {
      autoMarkedReadRef.current = thread.id
      if (!thread.isRead) {
        markThreadRead(thread.id, true)
      }
    }
  }, [thread?.id, autoMarkRead])

  useEffect(() => {
    if (!thread) return
    const init: Record<string, boolean> = {}
    messages.forEach((m, idx) => {
      init[m.id] = idx === messages.length - 1
    })
    setExpandedIds(init)
    setExpandedDetailsIds({})
    setVoice('colleague')
    setDraftText(thread.aiDrafts?.colleague ?? '')
    setAiSummary(null)
  }, [thread?.id])

  const unsubscribeUrl = useMemo(() => {
    if (!thread) return null
    return parseSafeUnsubscribeUrl(
      thread.listUnsubscribe || [...messages].reverse().find((m) => m.listUnsubscribe)?.listUnsubscribe
    )
  }, [thread?.listUnsubscribe, messages])

  if (!thread) {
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
            onPress={() => close()}
            accessibilityLabel="Back to inbox"
            style={styles.iconBtn}
          >
            <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
          </Pressable>
        </View>
        <View style={styles.fallbackWrap}>
          <Text style={[styles.fallbackText, { color: theme.textSecondary }]}>
            Conversation not found.
          </Text>
          <Pressable
            onPress={() => close()}
            style={[styles.secondaryBtn, { backgroundColor: theme.bgElevated, marginTop: 14 }]}
          >
            <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>Go back</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  const latestMessage = messages[messages.length - 1]
  const latestExternal = [...messages].reverse().find((m) => !m.isSelf) ?? latestMessage
  const draftMessage = findDraftMessage(thread.folderRole, messages)
  const isStandaloneDraft = thread.folderRole === 'drafts' && messages.length <= 1
  const draftRecipients = (draftMessage?.toAddresses ?? [])
    .map((a) => a.email.trim())
    .filter((e) => e.includes('@'))
  const draftAttachmentCount = draftMessage?.attachments?.length ?? 0

  const showLiveAiCard = !isDemoMode && aiConfig.provider !== 'off' && !isStandaloneDraft
  const showCompanionDraftCard = Boolean(thread.aiDrafts) && !showLiveAiCard && !isStandaloneDraft

  const openDraftInComposer = (msg: MobileThreadItem['messages'][number]) => {
    void Haptics.selectionAsync()
    router.push({
      pathname: '/compose',
      params: {
        sourceDraftThreadId: thread.id,
        sourceDraftMessageId: msg.id
      }
    })
  }

  const handleSendDraftNow = (msg: MobileThreadItem['messages'][number]) => {
    const toEmails = (msg.toAddresses ?? []).map((a) => a.email.trim()).filter((e) => e.includes('@'))
    if (toEmails.length === 0) {
      openDraftInComposer(msg)
      showToast('Add a recipient before sending', undefined, 2600)
      return
    }
    const ccEmails = (msg.ccAddresses ?? []).map((a) => a.email.trim()).filter((e) => e.includes('@'))
    const bccEmails = (msg.bccAddresses ?? []).map((a) => a.email.trim()).filter((e) => e.includes('@'))
    const attCount = msg.attachments?.length ?? 0
    const attNote = attCount > 0 ? `\nAttachments: ${attCount} file${attCount === 1 ? '' : 's'}` : ''
    Alert.alert(
      'Send draft?',
      `To: ${toEmails.join(', ')}\nSubject: ${thread.subject || '(No subject)'}${attNote}`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Edit First', onPress: () => openDraftInComposer(msg) },
        {
          text: 'Send',
          onPress: () => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
            const keepAttachmentIds = (msg.attachments ?? [])
              .map((a) => a.id)
              .filter((attId): attId is string => Boolean(attId))
            sendComposedEmailWithUndo({
              accountId: thread.accountId,
              to: toEmails.join(', '),
              cc: ccEmails.length > 0 ? ccEmails.join(', ') : undefined,
              bcc: bccEmails.length > 0 ? bccEmails.join(', ') : undefined,
              subject: thread.subject || '(No subject)',
              body: msg.body,
              inReplyTo: !isStandaloneDraft ? latestExternal?.messageIdHeader : undefined,
              references: !isStandaloneDraft ? latestExternal?.messageIdHeader : undefined,
              gmailThreadId: !isStandaloneDraft ? thread.id.split('::')[1] : undefined,
              sourceDraft: {
                threadId: thread.id,
                messageId: msg.id,
                preserveHtml: Boolean(msg.bodyHtml && msg.bodyHtml.trim().length > 0),
                keepAttachmentIds
              }
            })
            if (isStandaloneDraft) {
              closeAfterRemoval(thread.id)
            }
          }
        }
      ]
    )
  }

  const copyAddress = async (email: string) => {
    if (!email) return
    await Clipboard.setStringAsync(email)
    void Haptics.selectionAsync()
    showToast(`Copied ${email}`, undefined, 2000)
  }

  const buildReplyAllRecipients = () => {
    const ownEmail = thread.accountEmail.trim().toLowerCase()
    const seen = new Set<string>()
    const toList: string[] = []
    const ccList: string[] = []

    const pushTo = (email?: string) => {
      const clean = (email || '').trim()
      if (!clean) return
      const lower = clean.toLowerCase()
      if (lower === ownEmail || seen.has(lower)) return
      seen.add(lower)
      toList.push(clean)
    }

    const pushCc = (email?: string) => {
      const clean = (email || '').trim()
      if (!clean) return
      const lower = clean.toLowerCase()
      if (lower === ownEmail || seen.has(lower)) return
      seen.add(lower)
      ccList.push(clean)
    }

    pushTo(latestExternal?.fromEmail || thread.latestFrom.email)
    for (const addr of latestMessage?.toAddresses ?? []) pushTo(addr.email)
    if (latestExternal && latestExternal !== latestMessage) {
      for (const addr of latestExternal.toAddresses ?? []) pushTo(addr.email)
    }
    for (const addr of latestMessage?.ccAddresses ?? []) pushCc(addr.email)
    if (latestExternal && latestExternal !== latestMessage) {
      for (const addr of latestExternal.ccAddresses ?? []) pushCc(addr.email)
    }

    return {
      to: toList.join(', '),
      cc: ccList.join(', ')
    }
  }

  const openCompose = (mode: 'Reply' | 'Reply All' | 'Forward', customBody?: string) => {
    const inReplyTo = latestMessage?.messageIdHeader || ''
    if (mode === 'Forward') {
      router.push({
        pathname: '/compose',
        params: {
          threadId: thread.id,
          mode: 'Forward',
          subject: formatForwardSubject(thread.subject),
          body: customBody ?? buildForwardedBody(thread.subject, latestMessage),
          inReplyTo
        }
      })
      return
    }

    if (mode === 'Reply All') {
      const { to, cc } = buildReplyAllRecipients()
      router.push({
        pathname: '/compose',
        params: {
          threadId: thread.id,
          mode: 'Reply All',
          subject: formatReplySubject(thread.subject),
          to,
          cc,
          body: customBody ?? buildQuotedBody(latestMessage),
          inReplyTo
        }
      })
      return
    }

    const replyTo = latestExternal?.fromEmail || thread.latestFrom.email
    router.push({
      pathname: '/compose',
      params: {
        threadId: thread.id,
        mode: 'Reply',
        subject: formatReplySubject(thread.subject),
        to: replyTo,
        body: customBody ?? buildQuotedBody(latestMessage),
        inReplyTo
      }
    })
  }

  const handleSelectVoice = async (nextVoice: VoiceToneKey) => {
    void Haptics.selectionAsync()
    setVoice(nextVoice)
    if (thread.aiDrafts?.[nextVoice]) {
      setDraftText(thread.aiDrafts[nextVoice])
      return
    }
    if (!isDemoMode && aiConfig.provider !== 'off' && hydratedThread) {
      setAiBusy(true)
      try {
        const res = await draftThreadReplyAi(aiConfig, hydratedThread, nextVoice)
        setDraftText(res)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), undefined, 2800)
      } finally {
        setAiBusy(false)
      }
    }
  }

  const handleLiveSummarize = async () => {
    if (aiBusy || !hydratedThread) return
    setAiBusy(true)
    try {
      const summary = await summarizeThreadAi(aiConfig, hydratedThread)
      setAiSummary(summary)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), undefined, 2800)
    } finally {
      setAiBusy(false)
    }
  }

  const handleSendAiDraft = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    const inReplyTo = latestMessage?.messageIdHeader || undefined
    sendReplyWithUndo(
      thread.id,
      thread.latestFrom.name,
      draftText,
      inReplyTo ? { inReplyTo, references: inReplyTo } : undefined
    )
  }

  const handleQuickSend = () => {
    if (!quickReply.trim()) return
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    const inReplyTo = latestMessage?.messageIdHeader || undefined
    sendReplyWithUndo(
      thread.id,
      thread.latestFrom.name,
      quickReply,
      inReplyTo ? { inReplyTo, references: inReplyTo } : undefined
    )
    setQuickReply('')
  }

  const handleDeletePermanently = () => {
    Alert.alert(
      'Delete permanently?',
      'This conversation will be permanently deleted and cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)
            deleteThreadPermanently(thread.id)
            closeAfterRemoval(thread.id)
          }
        }
      ]
    )
  }

  const handleUnsubscribe = () => {
    if (!unsubscribeUrl) return
    const targetDesc = unsubscribeUrl.startsWith('mailto:')
      ? 'This will open your mail app to send an unsubscribe request.'
      : 'This will open the sender’s unsubscribe page in your browser.'
    Alert.alert('Unsubscribe?', targetDesc, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Unsubscribe',
        onPress: () => {
          void Linking.openURL(unsubscribeUrl)
        }
      }
    ])
  }

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bgMain }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Top Action Bar */}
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
          onPress={() => close()}
          accessibilityRole="button"
          accessibilityLabel={embedded ? 'Close conversation' : 'Back to inbox'}
          style={styles.iconBtn}
        >
          {embedded ? (
            <X size={21} color={theme.textPrimary} strokeWidth={2.1} />
          ) : (
            <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
          )}
        </Pressable>

        <View style={styles.topActions}>
          {thread.folderRole === 'inbox' && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setSnoozeOpen(true)
              }}
              accessibilityRole="button"
              accessibilityLabel="Snooze"
              style={styles.iconBtn}
            >
              <AlarmClock size={20} color={theme.textSecondary} strokeWidth={2} />
            </Pressable>
          )}

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setRemindOpen(true)
            }}
            accessibilityRole="button"
            accessibilityLabel={hasReminder ? 'Follow-up reminder is set. Add another' : 'Remind me to follow up'}
            style={styles.iconBtn}
          >
            <Bell size={20} color={hasReminder ? theme.accentText : theme.textSecondary} strokeWidth={2} />
          </Pressable>

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setMoveOpen(true)
            }}
            accessibilityRole="button"
            accessibilityLabel="Move to folder"
            style={styles.iconBtn}
          >
            <FolderInput size={20} color={theme.textSecondary} strokeWidth={2} />
          </Pressable>

          <Pressable
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
              markThreadRead(thread.id, false)
              close()
            }}
            accessibilityLabel="Mark unread"
            style={styles.iconBtn}
          >
            <Mail size={20} color={theme.textSecondary} strokeWidth={2} />
          </Pressable>

          {thread.folderRole !== 'inbox' && (
            <Pressable
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                unarchiveThread(thread.id)
                closeAfterRemoval(thread.id)
              }}
              accessibilityLabel="Move to Inbox"
              style={styles.iconBtn}
            >
              <Inbox size={20} color={theme.textSecondary} strokeWidth={2} />
            </Pressable>
          )}

          {thread.folderRole !== 'archive' && (
            <Pressable
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                archiveThread(thread.id)
                closeAfterRemoval(thread.id)
              }}
              accessibilityLabel="Archive thread"
              style={styles.iconBtn}
            >
              <Archive size={20} color={theme.textSecondary} strokeWidth={2} />
            </Pressable>
          )}

          {thread.folderRole === 'trash' ? (
            <Pressable
              onPress={handleDeletePermanently}
              accessibilityLabel="Delete permanently"
              style={styles.iconBtn}
            >
              <Trash2 size={20} color={theme.danger} strokeWidth={2} />
            </Pressable>
          ) : (
            <Pressable
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                trashThread(thread.id)
                closeAfterRemoval(thread.id)
              }}
              accessibilityLabel="Move to Trash"
              style={styles.iconBtn}
            >
              <Trash2 size={20} color={theme.textSecondary} strokeWidth={2} />
            </Pressable>
          )}
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* Subject + Star */}
        <View style={styles.subjectRow}>
          <Text style={[styles.subject, { color: theme.textPrimary }]}>{thread.subject}</Text>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              toggleStarThread(thread.id)
            }}
            accessibilityLabel={thread.isStarred ? 'Remove star' : 'Star conversation'}
            style={styles.iconBtn}
          >
            <Star
              size={20}
              color={thread.isStarred ? theme.amber : theme.textMuted}
              fill={thread.isStarred ? theme.amber : 'none'}
              strokeWidth={2}
            />
          </Pressable>
        </View>

        {/* Account Pill + Trackers Blocked Shield + Unsubscribe */}
        <View style={styles.metaRow}>
          <View style={[styles.metaPill, { backgroundColor: theme.bgElevated }]}>
            <AccountBadge icon={thread.accountIcon} color={thread.accountColor} size="xs" />
            <Text style={[styles.metaText, { color: theme.textSecondary }]}>
              {thread.accountName} · {thread.accountEmail}
            </Text>
          </View>
          {thread.trackersBlocked > 0 && (
            <View
              style={[
                styles.metaPill,
                {
                  backgroundColor: theme.isDark
                    ? 'rgba(45, 212, 191, 0.16)'
                    : 'rgba(15, 118, 110, 0.12)'
                }
              ]}
            >
              <ShieldCheck size={13} color={theme.success} strokeWidth={2.2} />
              <Text style={[styles.metaText, { color: theme.success }]}>
                {thread.trackersBlocked} tracker{thread.trackersBlocked === 1 ? '' : 's'} blocked
              </Text>
            </View>
          )}
          {unsubscribeUrl && (
            <Pressable
              onPress={handleUnsubscribe}
              accessibilityLabel="Unsubscribe from sender"
              style={[
                styles.metaPill,
                {
                  backgroundColor: theme.bgElevated,
                  borderWidth: 1,
                  borderColor: theme.borderStrong
                }
              ]}
            >
              <MailMinus size={13} color={theme.textSecondary} strokeWidth={2.1} />
              <Text style={[styles.metaText, { color: theme.textSecondary }]}>Unsubscribe</Text>
            </Pressable>
          )}
        </View>

        {/* Synced Draft Action Banner */}
        {draftMessage && (
          <View
            style={[
              styles.draftBanner,
              {
                backgroundColor: theme.bgElevated,
                borderColor: theme.borderStrong
              }
            ]}
          >
            <View style={styles.draftBannerHeader}>
              <View style={[styles.draftBadge, { backgroundColor: theme.amberSoft }]}>
                <FileEdit size={13} color={theme.amber} strokeWidth={2.2} />
                <Text style={[styles.draftBadgeText, { color: theme.amber }]}>Unsent Draft</Text>
              </View>
              <Text numberOfLines={1} style={[styles.draftMetaText, { color: theme.textSecondary }]}>
                {draftRecipients.length > 0
                  ? `To: ${draftRecipients.join(', ')}`
                  : 'No recipient yet'}
                {draftAttachmentCount > 0
                  ? ` · ${draftAttachmentCount} attachment${draftAttachmentCount === 1 ? '' : 's'}`
                  : ''}
              </Text>
            </View>
            <View style={styles.draftBannerActions}>
              {draftRecipients.length > 0 && (
                <Pressable
                  onPress={() => handleSendDraftNow(draftMessage)}
                  accessibilityRole="button"
                  accessibilityLabel="Send draft"
                  style={[styles.primaryBtn, { backgroundColor: theme.accentBtn }]}
                >
                  <Send size={14} color={theme.onPrimary} strokeWidth={2.3} />
                  <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>Send Draft</Text>
                </Pressable>
              )}
              <Pressable
                onPress={() => openDraftInComposer(draftMessage)}
                accessibilityRole="button"
                accessibilityLabel="Edit draft"
                style={[
                  draftRecipients.length > 0 ? styles.secondaryBtn : styles.primaryBtn,
                  {
                    backgroundColor: draftRecipients.length > 0 ? theme.bgMain : theme.accentBtn,
                    borderWidth: draftRecipients.length > 0 ? 1 : 0,
                    borderColor: theme.borderStrong
                  }
                ]}
              >
                <FileEdit
                  size={14}
                  color={draftRecipients.length > 0 ? theme.textPrimary : theme.onPrimary}
                  strokeWidth={2.2}
                />
                <Text
                  style={[
                    draftRecipients.length > 0 ? styles.secondaryBtnText : styles.primaryBtnText,
                    { color: draftRecipients.length > 0 ? theme.textPrimary : theme.onPrimary }
                  ]}
                >
                  Edit & Send
                </Text>
              </Pressable>
            </View>
          </View>
        )}

        {/* Scam Warning Banner */}
        {Boolean(thread.scamWarning) && (
          <View
            style={[
              styles.scamBanner,
              {
                backgroundColor: theme.dangerSoft,
                borderColor: theme.danger
              }
            ]}
          >
            <AlertTriangle size={16} color={theme.danger} strokeWidth={2.2} />
            <Text style={[styles.scamText, { color: theme.danger }]}>{thread.scamWarning}</Text>
          </View>
        )}

        {/* 1-Tap Sign-In / 2FA Code Banner */}
        {thread.signInCode && (
          <Pressable
            onPress={async () => {
              await Clipboard.setStringAsync((thread.signInCode || '').replace(/\s+/g, ''))
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
              showToast(`Copied sign-in code ${thread.signInCode}`, undefined, 2200)
            }}
            style={[
              styles.metaPill,
              {
                marginTop: 12,
                paddingVertical: 10,
                paddingHorizontal: 14,
                borderRadius: 12,
                backgroundColor: theme.accentSoft,
                justifyContent: 'space-between'
              }
            ]}
          >
            <Text style={{ color: theme.accentText, fontSize: 13, fontWeight: '700' }}>
              Sign-in code: {thread.signInCode}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              <Copy size={14} color={theme.accentText} />
              <Text style={{ color: theme.accentText, fontSize: 12.5, fontWeight: '700' }}>
                Copy
              </Text>
            </View>
          </Pressable>
        )}

        {/* A meeting found in the conversation's text */}
        {thread.implicitEvent && !messages.some((m) => m.invite) && (
          <FoundEventCard threadId={thread.id} event={thread.implicitEvent} theme={theme} />
        )}

        {/* Collapsible Message Stack */}
        {messages.map((m, idx) => {
          const isLatest = idx === messages.length - 1
          const isExpanded = expandedIds[m.id] ?? isLatest
          const detailsOpen = Boolean(expandedDetailsIds[m.id])
          // Says which folder this one message is in when it is not the folder being viewed
          const folderPill = messageFolderPill(
            m,
            messages.length,
            { activeFolder, openFolderName, searchActive: spansFolders },
            accountProvider
          )
          const msgAttachments =
            m.attachments && m.attachments.length > 0
              ? m.attachments
              : m.attachment
                ? [m.attachment]
                : []

          if (!isExpanded) {
            return (
              <Pressable
                key={m.id}
                onPress={() => setExpandedIds((prev) => ({ ...prev, [m.id]: true }))}
                style={[styles.collapsedCard, { backgroundColor: theme.bgElevated }]}
              >
                <ChevronRight size={15} color={theme.textMuted} />
                <View style={[styles.miniAvatar, { backgroundColor: theme.bgMain }]}>
                  <Text style={[styles.miniAvatarText, { color: theme.textSecondary }]}>
                    {m.initials}
                  </Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.collapsedSender, { color: theme.textPrimary }]}>
                    {m.fromName}
                  </Text>
                  <Text numberOfLines={1} style={[styles.collapsedSnippet, { color: theme.textMuted }]}>
                    {m.snippet}
                  </Text>
                </View>
                {folderPill && <MessageFolderPill indicator={folderPill} themeId={themeId} />}
                <Text style={[styles.timeText, { color: theme.textMuted }]}>{m.dateLabel}</Text>
              </Pressable>
            )
          }

          return (
            <View
              key={m.id}
              style={[
                styles.expandedMsg,
                { borderTopColor: theme.borderSubtle }
              ]}
            >
              <View style={styles.msgHdr}>
                <Pressable
                  onPress={() => {
                    if (!isLatest) {
                      setExpandedIds((prev) => ({ ...prev, [m.id]: false }))
                    }
                  }}
                  style={styles.msgHdrLeft}
                >
                  {!isLatest && <ChevronDown size={15} color={theme.textMuted} />}
                  <View style={[styles.msgAvatar, { backgroundColor: theme.bgElevated }]}>
                    <Text style={[styles.msgAvatarText, { color: theme.textSecondary }]}>
                      {m.initials}
                    </Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.msgSender, { color: theme.textPrimary }]}>
                      {m.fromName}
                    </Text>
                    <Pressable
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setExpandedDetailsIds((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                      }}
                      accessibilityLabel="Toggle recipient details"
                      style={styles.recipientTapRow}
                    >
                      <Text numberOfLines={1} style={[styles.msgSub, { color: theme.textMuted }]}>
                        {m.fromEmail} · {m.toLabel}
                      </Text>
                      <ChevronDown
                        size={13}
                        color={theme.textMuted}
                        style={{
                          transform: [{ rotate: detailsOpen ? '180deg' : '0deg' }]
                        }}
                      />
                    </Pressable>
                  </View>
                </Pressable>
                <View style={styles.msgHdrRight}>
                  {folderPill && <MessageFolderPill indicator={folderPill} themeId={themeId} />}
                  <Text style={[styles.timeText, { color: theme.textMuted }]}>{m.timeLabel}</Text>
                </View>
              </View>

              {detailsOpen && (
                <View
                  style={[
                    styles.detailsCard,
                    { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                  ]}
                >
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.textMuted }]}>From</Text>
                    <View style={styles.detailValues}>
                      <Pressable
                        onPress={() => void copyAddress(m.fromEmail)}
                        style={[styles.addrChip, { backgroundColor: theme.bgMain }]}
                      >
                        <Text style={[styles.addrText, { color: theme.textPrimary }]}>
                          {m.fromName && m.fromName !== m.fromEmail
                            ? `${m.fromName} <${m.fromEmail}>`
                            : m.fromEmail}
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.textMuted }]}>To</Text>
                    <View style={styles.detailValues}>
                      {m.toAddresses && m.toAddresses.length > 0 ? (
                        m.toAddresses.map((addr, aIdx) => (
                          <Pressable
                            key={`to-${aIdx}-${addr.email}`}
                            onPress={() => void copyAddress(addr.email)}
                            style={[styles.addrChip, { backgroundColor: theme.bgMain }]}
                          >
                            <Text style={[styles.addrText, { color: theme.textPrimary }]}>
                              {addr.name ? `${addr.name} <${addr.email}>` : addr.email}
                            </Text>
                          </Pressable>
                        ))
                      ) : (
                        <Text style={[styles.detailFallback, { color: theme.textSecondary }]}>
                          {m.toLabel}
                        </Text>
                      )}
                    </View>
                  </View>

                  {m.ccAddresses && m.ccAddresses.length > 0 && (
                    <View style={styles.detailRow}>
                      <Text style={[styles.detailLabel, { color: theme.textMuted }]}>Cc</Text>
                      <View style={styles.detailValues}>
                        {m.ccAddresses.map((addr, aIdx) => (
                          <Pressable
                            key={`cc-${aIdx}-${addr.email}`}
                            onPress={() => void copyAddress(addr.email)}
                            style={[styles.addrChip, { backgroundColor: theme.bgMain }]}
                          >
                            <Text style={[styles.addrText, { color: theme.textPrimary }]}>
                              {addr.name ? `${addr.name} <${addr.email}>` : addr.email}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  )}

                  {m.bccAddresses && m.bccAddresses.length > 0 && (
                    <View style={styles.detailRow}>
                      <Text style={[styles.detailLabel, { color: theme.textMuted }]}>Bcc</Text>
                      <View style={styles.detailValues}>
                        {m.bccAddresses.map((addr, aIdx) => (
                          <Pressable
                            key={`bcc-${aIdx}-${addr.email}`}
                            onPress={() => void copyAddress(addr.email)}
                            style={[styles.addrChip, { backgroundColor: theme.bgMain }]}
                          >
                            <Text style={[styles.addrText, { color: theme.textPrimary }]}>
                              {addr.name ? `${addr.name} <${addr.email}>` : addr.email}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  )}

                  <Text style={[styles.detailHint, { color: theme.textMuted }]}>
                    Tap any address to copy · {m.dateLabel}, {m.timeLabel}
                  </Text>
                </View>
              )}

              {m.invite && (
                <InviteCard
                  threadId={thread.id}
                  messageId={m.id}
                  invite={m.invite}
                  accountEmail={thread.accountEmail}
                  theme={theme}
                />
              )}

              {m.bodyHtml && m.bodyHtml.trim().length > 0 ? (
                <SandboxedEmailView html={m.bodyHtml} themeId={themeId} senderEmail={m.fromEmail} senderName={m.fromName} />
              ) : (
                <Text style={[styles.bodyText, { color: theme.textPrimary }]}>{m.body}</Text>
              )}

              {msgAttachments.length > 0 && (
                <View style={styles.attList}>
                  {msgAttachments.map((att, aIdx) => (
                    <AttachmentChip
                      key={`${m.id}-att-${aIdx}-${att.filename}`}
                      theme={theme}
                      attachment={{
                        messageId: m.id,
                        attachmentId: 'id' in att && typeof att.id === 'string' ? att.id : undefined,
                        index: aIdx,
                        filename: att.filename,
                        mimeType: 'mimeType' in att && typeof att.mimeType === 'string' ? att.mimeType : undefined,
                        sizeLabel: att.sizeLabel
                      }}
                      unavailableReason={
                        isDemoMode
                          ? 'This is sample mail. Attachments open once you add a real account.'
                          : canDownloadAttachments({ provider: accountProvider ?? 'imap' })
                            ? null
                            : 'Attachments for this account open in EveryBox on your computer.'
                      }
                      onNotice={(message) => showToast(message, undefined, 3600)}
                    />
                  ))}
                </View>
              )}
            </View>
          )
        })}

        {/* Live Private AI Actions (single deduplicated AI card when AI configured in Settings) */}
        {showLiveAiCard && (
          <View style={[styles.aiDraftBand, { backgroundColor: theme.bgElevated }]}>
            <View style={styles.aiDraftTop}>
              <Sparkles size={15} color={theme.accentText} strokeWidth={2.2} />
              <Text style={[styles.aiDraftTitle, { color: theme.accentText }]}>Private AI</Text>
              <Text style={[styles.aiDraftSrc, { color: theme.textMuted }]}>
                · {aiConfig.provider}
              </Text>
            </View>
            <View style={[styles.aiActions, { marginTop: 10 }]}>
              <Pressable
                disabled={aiBusy}
                onPress={() => void handleLiveSummarize()}
                style={[styles.secondaryBtn, { backgroundColor: theme.bgMain, opacity: aiBusy ? 0.6 : 1 }]}
              >
                <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                  {aiBusy ? 'Working…' : 'Summarize Thread'}
                </Text>
              </Pressable>
              <Pressable
                disabled={aiBusy}
                onPress={() => void handleSelectVoice(voice)}
                style={[styles.primaryBtn, { backgroundColor: theme.accentBtn, opacity: aiBusy ? 0.6 : 1 }]}
              >
                <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>
                  Draft Reply
                </Text>
              </Pressable>
            </View>
            {aiSummary && (
              <Text style={[styles.bodyText, { color: theme.textPrimary, marginTop: 10 }]}>
                {aiSummary}
              </Text>
            )}
            {draftText.trim().length > 0 && (
              <>
                <View style={[styles.voiceRow, { borderBottomColor: theme.borderSubtle }]}>
                  {VOICE_OPTIONS.map((opt) => {
                    const active = voice === opt.key
                    return (
                      <Pressable
                        key={opt.key}
                        onPress={() => void handleSelectVoice(opt.key)}
                        style={[
                          styles.voicePill,
                          { backgroundColor: active ? theme.accentSoft : theme.bgMain }
                        ]}
                      >
                        <Text
                          style={[
                            styles.voicePillText,
                            { color: active ? theme.accentText : theme.textSecondary }
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
                <TextInput
                  value={draftText}
                  onChangeText={setDraftText}
                  multiline
                  style={[styles.draftInput, { color: theme.textPrimary }]}
                />
                <View style={styles.aiActions}>
                  <Pressable
                    onPress={handleSendAiDraft}
                    style={[styles.primaryBtn, { backgroundColor: theme.accentBtn }]}
                  >
                    <Send size={14} color={theme.onPrimary} strokeWidth={2.3} />
                    <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>Send</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => openCompose('Reply', draftText)}
                    style={[styles.secondaryBtn, { backgroundColor: theme.bgMain }]}
                  >
                    <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                      Edit in Composer
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        )}

        {/* Companion / Demo AI Draft Ready Band (only rendered when Live AI card is not shown) */}
        {showCompanionDraftCard && (
          <View style={[styles.aiDraftBand, { backgroundColor: theme.bgElevated }]}>
            <View style={styles.aiDraftTop}>
              <Sparkles size={15} color={theme.accentText} strokeWidth={2.2} />
              <Text style={[styles.aiDraftTitle, { color: theme.accentText }]}>
                AI Draft Ready
              </Text>
              <Text style={[styles.aiDraftSrc, { color: theme.textMuted }]}>· Companion AI</Text>
            </View>

            <View style={[styles.voiceRow, { borderBottomColor: theme.borderSubtle }]}>
              {VOICE_OPTIONS.map((opt) => {
                const active = voice === opt.key
                return (
                  <Pressable
                    key={opt.key}
                    onPress={() => void handleSelectVoice(opt.key)}
                    style={[
                      styles.voicePill,
                      { backgroundColor: active ? theme.accentSoft : theme.bgMain }
                    ]}
                  >
                    <Text
                      style={[
                        styles.voicePillText,
                        { color: active ? theme.accentText : theme.textSecondary }
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>

            <TextInput
              value={draftText}
              onChangeText={setDraftText}
              multiline
              style={[styles.draftInput, { color: theme.textPrimary }]}
            />

            <View style={styles.aiActions}>
              <Pressable
                onPress={handleSendAiDraft}
                style={[styles.primaryBtn, { backgroundColor: theme.accentBtn }]}
              >
                <Send size={14} color={theme.onPrimary} strokeWidth={2.3} />
                <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>Send</Text>
              </Pressable>
              <Pressable
                onPress={() => openCompose('Reply', draftText)}
                style={[styles.secondaryBtn, { backgroundColor: theme.bgMain }]}
              >
                <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                  Edit in Composer
                </Text>
              </Pressable>
            </View>
          </View>
        )}
      </ScrollView>

      {/* Sticky Bottom Action Bar: Send/Edit controls for Drafts, Quick Reply for received mail */}
      {isStandaloneDraft && draftMessage ? (
        <View
          style={[
            styles.draftBottomBar,
            {
              backgroundColor: theme.bgNavBar,
              borderTopColor: theme.borderSubtle,
              paddingBottom: embedded ? 10 : Math.max(10, insets.bottom + 4)
            }
          ]}
        >
          <Pressable
            onPress={() => openDraftInComposer(draftMessage)}
            accessibilityRole="button"
            accessibilityLabel="Edit draft"
            style={[
              styles.draftBarBtn,
              {
                backgroundColor: draftRecipients.length > 0 ? theme.bgElevated : theme.accentBtn,
                borderWidth: draftRecipients.length > 0 ? 1 : 0,
                borderColor: theme.borderStrong
              }
            ]}
          >
            <FileEdit
              size={15}
              color={draftRecipients.length > 0 ? theme.textPrimary : theme.onPrimary}
              strokeWidth={2.2}
            />
            <Text
              style={[
                styles.primaryBtnText,
                { color: draftRecipients.length > 0 ? theme.textPrimary : theme.onPrimary }
              ]}
            >
              Edit & Send
            </Text>
          </Pressable>
          {draftRecipients.length > 0 && (
            <Pressable
              onPress={() => handleSendDraftNow(draftMessage)}
              accessibilityRole="button"
              accessibilityLabel="Send draft now"
              style={[styles.draftBarBtn, { backgroundColor: theme.accentBtn }]}
            >
              <Send size={15} color={theme.onPrimary} strokeWidth={2.3} />
              <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>Send Draft</Text>
            </Pressable>
          )}
        </View>
      ) : (
        <View
          style={[
            styles.quickReplyBar,
            {
              backgroundColor: theme.bgNavBar,
              borderTopColor: theme.borderSubtle,
              // Beside the list, the tab bar below already keeps clear of the system bar
              paddingBottom: embedded ? 10 : Math.max(10, insets.bottom + 4)
            }
          ]}
        >
          <View
            style={[
              styles.quickInputWrap,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <Pressable
              onPress={() => openCompose('Reply', quickReply.trim() ? quickReply : undefined)}
              accessibilityLabel="Reply in full composer"
              hitSlop={6}
            >
              <Reply size={16} color={theme.textMuted} />
            </Pressable>
            <TextInput
              value={quickReply}
              onChangeText={setQuickReply}
              placeholder={`Quick reply to ${thread.latestFrom.name.split(' ')[0]}…`}
              placeholderTextColor={theme.textMuted}
              returnKeyType="send"
              onSubmitEditing={handleQuickSend}
              style={[styles.quickInput, { color: theme.textPrimary }]}
            />
            {quickReply.trim().length > 0 && (
              <Pressable onPress={handleQuickSend} style={styles.quickSendBtn}>
                <Send size={16} color={theme.accentText} />
              </Pressable>
            )}
          </View>

          <Pressable
            onPress={() => openCompose('Reply All')}
            accessibilityLabel="Reply all"
            style={styles.iconBtn}
          >
            <ReplyAll size={20} color={theme.textSecondary} />
          </Pressable>

          <Pressable
            onPress={() => openCompose('Forward')}
            accessibilityLabel="Forward"
            style={styles.iconBtn}
          >
            <Forward size={20} color={theme.textSecondary} />
          </Pressable>
        </View>
      )}
      <SnoozeSheet
        visible={snoozeOpen}
        theme={theme}
        threadIds={[thread.id]}
        onClose={() => setSnoozeOpen(false)}
        onSnoozed={() => closeAfterRemoval(thread.id)}
      />
      <ReminderSheet
        visible={remindOpen}
        theme={theme}
        target={{
          threadId: thread.id,
          accountId: thread.accountId,
          subject: thread.subject,
          sender: thread.latestFrom.name || thread.latestFrom.email
        }}
        onClose={() => setRemindOpen(false)}
      />
      <MoveToFolderSheet
        visible={moveOpen}
        threadIds={[thread.id]}
        onClose={() => setMoveOpen(false)}
        onMoved={() => closeAfterRemoval(thread.id)}
      />
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingBottom: 4,
    borderBottomWidth: 1
  },
  topActions: { flexDirection: 'row', alignItems: 'center' },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  fallbackWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24
  },
  fallbackText: {
    fontSize: 15,
    textAlign: 'center'
  },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 32 },
  subjectRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 6
  },
  subject: {
    flex: 1,
    fontSize: 20,
    fontWeight: '700',
    lineHeight: 26,
    letterSpacing: -0.25,
    paddingTop: 6
  },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  metaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6
  },
  metaText: { fontSize: 12, fontWeight: '600' },
  scamBanner: {
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  scamText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 18
  },
  collapsedCard: {
    marginTop: 12,
    padding: 10,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 54
  },
  miniAvatar: {
    width: 28,
    height: 28,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  miniAvatarText: { fontSize: 11.5, fontWeight: '700' },
  collapsedSender: { fontSize: 13, fontWeight: '700' },
  collapsedSnippet: { fontSize: 12, marginTop: 1 },
  timeText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  expandedMsg: { marginTop: 14, paddingTop: 14, borderTopWidth: 1 },
  msgHdr: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  msgHdrRight: {
    alignItems: 'flex-end',
    gap: 4
  },
  msgHdrLeft: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 },
  msgAvatar: {
    width: 36,
    height: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  msgAvatarText: { fontSize: 12.5, fontWeight: '700' },
  msgSender: { fontSize: 14.5, fontWeight: '700' },
  recipientTapRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 1
  },
  msgSub: { fontSize: 12, flexShrink: 1 },
  detailsCard: {
    marginTop: 10,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8
  },
  detailLabel: {
    width: 36,
    fontSize: 11.5,
    fontWeight: '700',
    paddingTop: 4
  },
  detailValues: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5
  },
  addrChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6
  },
  addrText: {
    fontSize: 12,
    fontWeight: '500'
  },
  detailFallback: {
    fontSize: 12,
    paddingTop: 3
  },
  detailHint: {
    fontSize: 11,
    marginTop: 2
  },
  bodyText: { fontSize: 15, lineHeight: 23, marginTop: 12 },
  attList: {
    marginTop: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  attChip: {
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8
  },
  attName: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  attSize: { fontSize: 12 },
  aiDraftBand: {
    marginTop: 16,
    padding: 14,
    borderRadius: 14
  },
  aiDraftTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  aiDraftTitle: { fontSize: 13.5, fontWeight: '700' },
  aiDraftSrc: { fontSize: 12 },
  voiceRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
    paddingBottom: 10,
    borderBottomWidth: 1
  },
  voicePill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  voicePillText: { fontSize: 12.5, fontWeight: '600' },
  draftInput: {
    marginTop: 10,
    fontSize: 14.5,
    lineHeight: 21,
    minHeight: 72,
    textAlignVertical: 'top'
  },
  aiActions: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 },
  primaryBtn: {
    height: 44,
    paddingHorizontal: 18,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7
  },
  primaryBtnText: { fontSize: 13.5, fontWeight: '700' },
  secondaryBtn: {
    height: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7
  },
  secondaryBtnText: { fontSize: 13.5, fontWeight: '600' },
  draftBanner: {
    marginTop: 12,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10
  },
  draftBannerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8
  },
  draftBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999
  },
  draftBadgeText: { fontSize: 12, fontWeight: '700' },
  draftMetaText: { fontSize: 12.5, flex: 1, minWidth: 120 },
  draftBannerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 10
  },
  draftBottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 10,
    paddingHorizontal: 14,
    borderTopWidth: 1
  },
  draftBarBtn: {
    flex: 1,
    height: 44,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7
  },
  quickReplyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingTop: 8,
    paddingLeft: 12,
    paddingRight: 4,
    borderTopWidth: 1
  },
  quickInputWrap: {
    flex: 1,
    height: 46,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  quickInput: { flex: 1, fontSize: 14 },
  quickSendBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }
})
