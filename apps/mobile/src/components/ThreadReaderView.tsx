import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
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
  ArrowDown,
  ArrowLeft,
  Bell,
  ChevronDown,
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
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X
} from 'lucide-react-native'
import { LinearGradient } from 'expo-linear-gradient'
import {
  arrangeConversation,
  getThemeTokens,
  hexToRgba,
  personHues,
  shouldExpandQuotedByDefault
} from '@everybox/shared'
import { draftThreadReplyAi, summarizeThreadAi } from '../ai/mobileAi'
import { listAccounts, loadThreadMessages, updateMessageBodyHtml } from '../db/mobileDatabase'
import { companionResolveInlineImages } from '../sync/companionClient'
import { useMobileStore } from '../store/useMobileStore'
import type { MobileThreadItem, VoiceToneKey } from '../data/demoData'
import { answerRecipients, draftKeepsHtml, draftSendProblem, findDraftMessage, isMessageEmpty, isPlainAddress, messageToAnswer, recipientsIn, sendingDomain } from '../data/composeLogic'
import { offerCompose } from '../data/composeHandoff'
import { unsubscribeLink } from '../data/workflowLogic'
import { isGmailAccount, messageFolderPill, spamActionFor } from '../data/folderLogic'
import { AccountBadge } from './AccountBadge'
import { MessageAvatar, MessagePile, MessagePreview, PileRow } from './ConversationParts'
import { FoundEventCard, InviteCard } from './InviteCard'
import { MessageFolderPill } from './MessageFolderPill'
import { MoveToFolderSheet } from './MoveToFolderSheet'
import { ReminderSheet, SnoozeSheet } from './WorkflowSheets'
import { useWorkflowStore } from '../store/useWorkflowStore'
import { PlainTextBody } from './PlainTextBody'
import { SandboxedEmailView } from './SandboxedEmailView'
import { AttachmentChip } from './AttachmentChip'
import { canDownloadAttachments } from '../data/attachmentFiles'

const VOICE_OPTIONS: { key: VoiceToneKey; label: string }[] = [
  { key: 'colleague', label: 'Colleague' },
  { key: 'executive', label: 'Executive' },
  { key: 'personal', label: 'Warm' }
]

type ThreadMessage = MobileThreadItem['messages'][number]

// How many messages before the newest are shown; the ones before them are in the "Older" pile
const RECENT_MESSAGES = 3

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
  // Before the first paint, so "Conversation not found" does not flash; again once the database is open
  const initialized = useMobileStore((s) => s.initialized)
  const openStoredThread = useMobileStore((s) => s.openStoredThread)
  useLayoutEffect(() => {
    if (id && initialized) openStoredThread(id)
  }, [id, initialized, openStoredThread])
  const markThreadRead = useMobileStore((s) => s.markThreadRead)
  const toggleStarThread = useMobileStore((s) => s.toggleStarThread)
  const archiveThread = useMobileStore((s) => s.archiveThread)
  const unarchiveThread = useMobileStore((s) => s.unarchiveThread)
  const trashThread = useMobileStore((s) => s.trashThread)
  const markSpam = useMobileStore((s) => s.markSpam)
  const deleteThreadPermanently = useMobileStore((s) => s.deleteThreadPermanently)
  const sendReplyWithUndo = useMobileStore((s) => s.sendReplyWithUndo)
  const sendComposedEmailWithUndo = useMobileStore((s) => s.sendComposedEmailWithUndo)
  const draftSends = useMobileStore((s) => s.draftSends)
  const undoDraftSend = useMobileStore((s) => s.undoDraftSend)
  const showToast = useMobileStore((s) => s.showToast)
  const activeFolder = useMobileStore((s) => s.activeFolder)
  const openFolderName = useMobileStore((s) => s.openFolder?.name ?? null)
  // Bumped when an invite is answered or a found meeting is added, so the stored messages are read again
  const inviteRevision = useMobileStore((s) => s.inviteRevision)
  // Gmail calls its junk folder Spam; other services, and accounts synced through the desktop, say Junk
  const inGmail = useMobileStore((s) => isGmailAccount(s.accounts.find((a) => a.id === thread?.accountId)))
  const accounts = useMobileStore((s) => s.accounts)
  const accountEmails = accounts.map((a) => a.email.toLowerCase())
  const rowStyle = useMobileStore((s) => s.rowStyle)
  const accountProvider = useMobileStore((s) => s.accounts.find((a) => a.id === thread?.accountId)?.provider)

  const spamAction = spamActionFor(thread ? [thread] : [])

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

  // Earlier messages opened in full
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  // Earlier messages that were unread when the conversation was opened stay out of the "Older" pile
  const [unreadIds, setUnreadIds] = useState<Record<string, boolean>>({})
  const [openPile, setOpenPile] = useState<'older' | 'trash' | null>(null)
  const scrollRef = useRef<ScrollView>(null)
  const [earlierY, setEarlierY] = useState(0)
  const pilesYRef = useRef(0)
  const [expandedDetailsIds, setExpandedDetailsIds] = useState<Record<string, boolean>>({})
  const [voice, setVoice] = useState<VoiceToneKey>('colleague')
  const [draftText, setDraftText] = useState(thread?.aiDrafts?.colleague ?? '')
  const [quickReply, setQuickReply] = useState('')
  // The message a reply was begun to. It stays when a newer message arrives meanwhile, so nobody who writes
  // into the conversation can turn a reply that is being typed or read over towards themselves.
  const [quickReplyTo, setQuickReplyTo] = useState<ThreadMessage | undefined>()
  const [draftReplyTo, setDraftReplyTo] = useState<ThreadMessage | undefined>()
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
    setExpandedIds({})
    setUnreadIds(Object.fromEntries(messages.filter((m) => m.isRead === false).map((m) => [m.id, true])))
    setOpenPile(null)
    scrollRef.current?.scrollTo({ y: 0, animated: false })
    setExpandedDetailsIds({})
    setVoice('colleague')
    setDraftText(thread.aiDrafts?.colleague ?? '')
    setDraftReplyTo(messageToAnswer(messages, thread.accountEmail))
    setQuickReplyTo(undefined)
    setAiSummary(null)
  }, [thread?.id])

  const unsubscribeUrl = useMemo(() => {
    if (!thread) return null
    return unsubscribeLink(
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

  const latestExternal = messageToAnswer(messages, thread.accountEmail)
  const draftMessage = findDraftMessage(thread.folderRole, messages)
  const draftSend = draftMessage && draftSends[draftMessage.id]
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
    const sourceDraft = {
      threadId: thread.id,
      messageId: msg.id,
      preserveHtml: draftKeepsHtml(accountProvider, msg.bodyHtml),
      keepAttachmentIds: (msg.attachments ?? []).map((a) => a.id).filter((attId): attId is string => Boolean(attId)),
      keepAttachments: (msg.attachments ?? []).map(({ filename, size }, index) => ({ index, filename, size }))
    }
    const problem = isDemoMode ? null : draftSendProblem({ id: thread.accountId, provider: accountProvider }, sourceDraft)
    if (problem) {
      Alert.alert('Draft not sent', problem, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Edit First', onPress: () => openDraftInComposer(msg) }
      ])
      return
    }
    const attCount = msg.attachments?.length ?? 0
    const attNote = attCount > 0 ? `\nAttachments: ${attCount} file${attCount === 1 ? '' : 's'}` : ''
    const emptyNote = attCount === 0 && !msg.bodyHtml?.includes('<img') && isMessageEmpty(msg.body) ? '\nThis message has no text.' : ''
    Alert.alert(
      'Send draft?',
      `To: ${toEmails.join(', ')}\nSubject: ${thread.subject || '(No subject)'}${attNote}${emptyNote}`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Edit First', onPress: () => openDraftInComposer(msg) },
        {
          text: 'Send',
          onPress: () => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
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
              sourceDraft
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

  // The composer takes the recipients, subject and quoted text from the conversation itself
  const openCompose = (mode: 'Reply' | 'Reply All' | 'Forward', body?: string) => {
    offerCompose({ body })
    router.push({ pathname: '/compose', params: { threadId: thread.id, mode } })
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
        setDraftReplyTo(latestExternal)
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

  const replyPeople = (answered: ThreadMessage | undefined): Array<{ name: string; email: string }> =>
    (answered ? answerRecipients(answered, thread.accountEmail) : [thread.latestFrom]).flatMap((p) =>
      recipientsIn(p.email).slice(0, 1).map((email) => ({ name: p.name || email, email }))
    )
  const replyAddress = (answered: ThreadMessage | undefined): string =>
    replyPeople(answered).map((p) => p.email).join(', ')

  const sendReplyTo = (answered: ThreadMessage | undefined, body: string): boolean => {
    const people = replyPeople(answered)
    const unusable = people.find((p) => !isPlainAddress(p.email, accountProvider === 'imap'))
    if (people.length === 0 || unusable) {
      showToast(unusable ? `This account cannot send to "${unusable.email}"` : 'There is no address to reply to', undefined, 3600)
      return false
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    const inReplyTo = answered?.messageIdHeader || layout.lead?.messageIdHeader || undefined
    sendReplyWithUndo(
      thread.id,
      people,
      body,
      inReplyTo ? { inReplyTo, references: inReplyTo } : undefined
    )
    return true
  }

  const handleSendAiDraft = () => {
    sendReplyTo(draftReplyTo ?? latestExternal, draftText)
  }

  const handleQuickReplyText = (text: string) => {
    if (!quickReply.trim()) setQuickReplyTo(latestExternal)
    setQuickReply(text)
  }

  const handleQuickSend = () => {
    if (!quickReply.trim()) return
    if (sendReplyTo(quickReplyTo ?? latestExternal, quickReply)) setQuickReply('')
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

  // Anyone can write the person's address into From, so that alone does not make a message theirs
  const isOwn = (m: ThreadMessage): boolean =>
    Boolean(m.isSelf) ||
    m.folderRole === 'drafts' ||
    (Boolean(m.senderVerified) && accountEmails.includes(m.fromEmail.toLowerCase()))
  const viewingTrash = activeFolder === 'trash' && !openFolderName && !spansFolders
  const layout = arrangeConversation(messages, viewingTrash)
  const recent = layout.earlier.filter((m, idx) => idx < RECENT_MESSAGES || unreadIds[m.id])
  const older = layout.earlier.filter((m) => !recent.includes(m))
  const pileMessages = openPile === 'trash' ? layout.trashed : older
  const hues = personHues(messages.filter((m) => !isOwn(m)).map((m) => m.fromEmail))
  const hueOf = (m: ThreadMessage): string => (!isOwn(m) && hues.get(m.fromEmail.toLowerCase())) || theme.accent
  // The account's color, shown the way the message list shows it
  const accountColor = accountEmails.length > 1 && rowStyle !== 'dot' ? thread.accountColor : undefined

  const setMessageOpen = (m: ThreadMessage, open: boolean): void => {
    void Haptics.selectionAsync()
    setExpandedIds((prev) => ({ ...prev, [m.id]: open }))
  }

  const togglePile = (kind: 'older' | 'trash'): void => {
    void Haptics.selectionAsync()
    const opening = openPile !== kind
    setOpenPile(opening ? kind : null)
    // The piles are at the bottom, so what they open would be below the screen
    if (opening) setTimeout(() => scrollRef.current?.scrollTo({ y: pilesYRef.current - 12 }), 60)
  }

  // A draft on its way out offers nothing that could send it a second time
  const draftSendStatus = draftSend && (
    <View style={styles.draftSending} accessibilityLiveRegion="polite">
      {draftSend !== 'scheduled' && <ActivityIndicator size="small" color={theme.accentText} />}
      <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
        {draftSend === 'scheduled' ? 'Waiting for its send time' : 'Sending…'}
      </Text>
      {draftSend === 'waiting' && (
        <Pressable
          onPress={() => draftMessage && undoDraftSend(draftMessage.id)}
          accessibilityRole="button"
          accessibilityLabel="Undo. Stop sending and keep the draft"
          style={[styles.secondaryBtn, { backgroundColor: theme.bgMain, borderWidth: 1, borderColor: theme.borderStrong }]}
        >
          <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>Undo</Text>
        </Pressable>
      )}
    </View>
  )

  /** One message as a card. Earlier ones are slimmer and start as a preview of their text. */
  const renderMessage = (m: ThreadMessage) => {
    const isLead = m === layout.lead
    const isDraft = m.folderRole === 'drafts'
    const isEarlier = !isLead && !isDraft
    const own = isOwn(m)
    const isOpen = !isEarlier || Boolean(expandedIds[m.id])
    const detailsOpen = Boolean(expandedDetailsIds[m.id])
    const tint = isLead ? accountColor : undefined
    const previous = isEarlier
      ? messages[messages.slice(0, messages.indexOf(m)).findLastIndex((e) => e.fromEmail === m.fromEmail)]
      : undefined
    // Says which folder this one message is in when it is not the folder being viewed
    const folderPill = messageFolderPill(
      m,
      messages.length,
      { activeFolder, openFolderName, searchActive: spansFolders },
      accountProvider
    )
    const msgAttachments =
      m.attachments && m.attachments.length > 0 ? m.attachments : m.attachment ? [m.attachment] : []

    return (
      <View
        key={m.id}
        style={[
          styles.card,
          {
            backgroundColor: theme.bgMain,
            borderStyle: isDraft ? 'dashed' : 'solid',
            borderColor: isDraft
              ? theme.danger
              : tint
                ? hexToRgba(tint, 0.34)
                : isEarlier && own
                  ? hexToRgba(theme.accent, 0.28)
                  : theme.borderStrong
          }
        ]}
      >
        <View
          style={[
            isEarlier ? styles.earlierHdr : styles.leadHdr,
            isEarlier && { backgroundColor: own ? hexToRgba(theme.accent, 0.11) : theme.bgElevated }
          ]}
        >
          {tint && rowStyle === 'gradient' && (
            <LinearGradient
              pointerEvents="none"
              colors={[
                hexToRgba(tint, theme.accountWashSelectedAlpha),
                hexToRgba(tint, theme.accountWashMidAlpha),
                'transparent'
              ]}
              locations={[0, 0.45, 0.8]}
              start={{ x: 0, y: 0.5 }}
              end={{ x: 1, y: 0.5 }}
              style={StyleSheet.absoluteFill}
            />
          )}
          {tint && <View pointerEvents="none" style={[styles.rail, { backgroundColor: tint }]} />}
          <MessageAvatar initials={m.initials} hue={hueOf(m)} size={isEarlier ? 26 : 36} theme={theme} />
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setExpandedDetailsIds((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
            }}
            accessibilityRole="button"
            accessibilityLabel={`${m.fromName}. Show who this was sent to`}
            accessibilityState={{ expanded: detailsOpen }}
            hitSlop={{ top: 8, bottom: 8 }}
            style={styles.hdrText}
          >
            <Text numberOfLines={1} style={[isEarlier ? styles.earlierSender : styles.msgSender, { color: theme.textPrimary }]}>
              {m.fromName}
            </Text>
            {!isEarlier && (
              <View style={styles.recipientTapRow}>
                <Text numberOfLines={1} style={[styles.msgSub, { color: theme.textMuted }]}>
                  {m.fromEmail} · {m.toLabel}
                </Text>
                <ChevronDown
                  size={13}
                  color={theme.textMuted}
                  style={{ transform: [{ rotate: detailsOpen ? '180deg' : '0deg' }] }}
                />
              </View>
            )}
          </Pressable>
          <View style={isEarlier ? styles.earlierHdrRight : styles.msgHdrRight}>
            {folderPill && <MessageFolderPill indicator={folderPill} themeId={themeId} />}
            <Text style={[styles.timeText, { color: theme.textMuted }]}>
              {m.dateLabel}, {m.timeLabel}
            </Text>
          </View>
        </View>

        <View style={isEarlier ? styles.earlierBody : styles.leadBody}>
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

          {!isOpen ? (
            <MessagePreview message={m} previous={previous} theme={theme} onOpen={() => setMessageOpen(m, true)} />
          ) : m.bodyHtml && m.bodyHtml.trim().length > 0 ? (
            <SandboxedEmailView
              html={m.bodyHtml}
              themeId={themeId}
              senderEmail={m.fromEmail}
              senderName={m.fromName}
              senderVerified={m.senderVerified}
              folderRole={m.folderRole ?? thread.folderRole}
              hideQuoted={!isEarlier && !shouldExpandQuotedByDefault(layout, m)}
            />
          ) : (
            <PlainTextBody
              body={m.body}
              style={[styles.bodyText, { color: theme.textPrimary }]}
              linkColor={theme.accentText}
            />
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

          {isEarlier && isOpen && (
            <Pressable
              onPress={() => setMessageOpen(m, false)}
              accessibilityRole="button"
              hitSlop={8}
              style={styles.showLess}
            >
              <Text style={[styles.showLessText, { color: theme.accentText }]}>Show less</Text>
            </Pressable>
          )}
        </View>
      </View>
    )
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

          {thread.folderRole === 'trash' && inGmail ? null : thread.folderRole === 'trash' ? (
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
        ref={scrollRef}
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
          {layout.earlier.length > 0 && (
            <Pressable
              onPress={() => scrollRef.current?.scrollTo({ y: recent.length > 0 ? earlierY : pilesYRef.current })}
              accessibilityRole="button"
              accessibilityLabel="Go to the earlier messages"
              hitSlop={8}
              style={[styles.metaPill, { backgroundColor: theme.bgElevated }]}
            >
              <Text style={[styles.metaText, { color: theme.accentText }]}>{layout.earlier.length} earlier</Text>
              <ArrowDown size={12} color={theme.accentText} strokeWidth={2.2} />
            </Pressable>
          )}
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
          {spamAction && (
            <Pressable
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                markSpam([thread.id], spamAction.spam)
                closeAfterRemoval(thread.id)
              }}
              accessibilityRole="button"
              accessibilityLabel={`${spamAction.label}. ${spamAction.detail}`}
              style={[
                styles.metaPill,
                {
                  backgroundColor: theme.bgElevated,
                  borderWidth: 1,
                  borderColor: theme.borderStrong
                }
              ]}
            >
              <ShieldAlert size={13} color={theme.textSecondary} strokeWidth={2.1} />
              <Text style={[styles.metaText, { color: theme.textSecondary }]}>{spamAction.label}</Text>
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
              {draftSendStatus || (
                <>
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
                </>
              )}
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
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: theme.accentText, fontSize: 13, fontWeight: '700' }}>
                Sign-in code: {thread.signInCode}
              </Text>
              <Text numberOfLines={1} ellipsizeMode="head" style={{ color: theme.accentText, fontSize: 12 }}>
                from {sendingDomain(thread.latestFrom.email)}
              </Text>
            </View>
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

        {/* Messages, newest first, with the reply tools under the newest */}
        <View style={styles.stack}>
          {layout.drafts.map((m) => renderMessage(m))}
          {layout.lead && renderMessage(layout.lead)}
        </View>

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
                <Text style={[styles.replyToText, { color: theme.textSecondary }]}>
                  To {replyAddress(draftReplyTo ?? latestExternal)}
                </Text>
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
            <Text style={[styles.replyToText, { color: theme.textSecondary }]}>
              To {replyAddress(draftReplyTo ?? latestExternal)}
            </Text>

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

        {recent.length > 0 && (
          <View style={styles.stack} onLayout={(e) => setEarlierY(e.nativeEvent.layout.y)}>
            {recent.map((m) => renderMessage(m))}
          </View>
        )}

        {(older.length > 0 || layout.trashed.length > 0) && (
          <View style={styles.piles} onLayout={(e) => (pilesYRef.current = e.nativeEvent.layout.y)}>
            {(
              [
                ['older', older],
                ['trash', layout.trashed]
              ] as const
            ).map(
              ([kind, pile]) =>
                pile.length > 0 && (
                  <MessagePile
                    key={kind}
                    kind={kind}
                    messages={pile}
                    open={openPile === kind}
                    accountColor={accountColor}
                    theme={theme}
                    onToggle={() => togglePile(kind)}
                  />
                )
            )}
          </View>
        )}
        {openPile && pileMessages.length > 0 && (
          <View style={[styles.pileList, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
            {pileMessages.map((m, idx) =>
              expandedIds[m.id] ? (
                <View key={m.id} style={styles.pileOpenMessage}>
                  {renderMessage(m)}
                </View>
              ) : (
                <PileRow
                  key={m.id}
                  message={m}
                  hue={hueOf(m)}
                  first={idx === 0}
                  theme={theme}
                  onOpen={() => setMessageOpen(m, true)}
                />
              )
            )}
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
          {draftSendStatus || (
            <>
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
            </>
          )}
        </View>
      ) : (
        <View style={{ backgroundColor: theme.bgNavBar, borderTopColor: theme.borderSubtle, borderTopWidth: 1 }}>
          {quickReply.trim().length > 0 && (
            <Text style={[styles.replyToText, styles.quickReplyTo, { color: theme.textSecondary }]}>
              To {replyAddress(quickReplyTo ?? latestExternal)}
            </Text>
          )}
          <View
            style={[
              styles.quickReplyBar,
              {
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
                onChangeText={handleQuickReplyText}
                placeholder={`Quick reply to ${(replyPeople(latestExternal)[0]?.name || thread.latestFrom.name).split(' ')[0]}…`}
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
  scrollContent: { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 32 },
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
  timeText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  stack: { marginTop: 14, gap: 10 },
  card: { borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  leadHdr: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 10 },
  earlierHdr: { flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 12, paddingVertical: 7 },
  rail: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3 },
  hdrText: { flex: 1, minWidth: 0 },
  earlierSender: { fontSize: 13.5, fontWeight: '700' },
  earlierHdrRight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  leadBody: { paddingHorizontal: 12, paddingBottom: 12 },
  earlierBody: { paddingHorizontal: 12, paddingTop: 9, paddingBottom: 10 },
  showLess: { alignSelf: 'flex-start', marginTop: 8 },
  showLessText: { fontSize: 13, fontWeight: '600' },
  piles: { flexDirection: 'row', gap: 12, marginTop: 14 },
  pileList: { marginTop: 8, borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  pileOpenMessage: { padding: 8 },
  msgHdrRight: {
    alignItems: 'flex-end',
    gap: 4
  },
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
  draftSending: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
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
    paddingRight: 4
  },
  quickReplyTo: { paddingTop: 8, paddingHorizontal: 16 },
  replyToText: { fontSize: 12, lineHeight: 16 },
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
