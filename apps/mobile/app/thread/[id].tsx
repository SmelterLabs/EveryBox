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
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Forward,
  Image as ImageIcon,
  Inbox,
  Mail,
  MailMinus,
  Paperclip,
  Reply,
  ReplyAll,
  Send,
  Share2,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  WifiOff
} from 'lucide-react-native'
import Svg, { Circle } from 'react-native-svg'
import { getThemeTokens } from '@everybox/shared'
import { draftThreadReplyAi, summarizeThreadAi } from '../../src/ai/mobileAi'
import { loadThreadMessages } from '../../src/db/mobileDatabase'
import { useMobileStore } from '../../src/store/useMobileStore'
import type { MobileThreadItem, VoiceToneKey } from '../../src/data/demoData'
import { AccountBadge } from '../../src/components/AccountBadge'
import { linkToOpen } from '../../src/components/emailDocument'
import { SandboxedEmailView } from '../../src/components/SandboxedEmailView'
import { canOpenAttachmentDirectly } from '../../src/sync/attachmentCache'
import {
  downloadAndOpenAttachment,
  isAttachmentCached,
  shareCachedAttachment,
  type AttachmentDownloadRequest
} from '../../src/sync/attachmentService'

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

export default function ThreadReaderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const router = useRouter()
  const insets = useSafeAreaInsets()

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
  const showToast = useMobileStore((s) => s.showToast)

  const theme = getThemeTokens(themeId)

  // Lazy-load this thread's messages/HTML from SQLite on demand instead of holding every body in Zustand
  const dbMessages = useMemo(() => {
    if (!thread || isDemoMode) return []
    try {
      return loadThreadMessages(thread.id)
    } catch {
      return []
    }
  }, [thread?.id, thread?.messageCount, thread?.lastMessageAt, isDemoMode])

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
    if (!thread) return
    if (autoMarkedReadRef.current !== thread.id) {
      autoMarkedReadRef.current = thread.id
      if (!thread.isRead) {
        markThreadRead(thread.id, true)
      }
    }
  }, [thread?.id])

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
            onPress={() => router.back()}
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
            onPress={() => router.back()}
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

  const showLiveAiCard = !isDemoMode && aiConfig.provider !== 'off'
  const showCompanionDraftCard = Boolean(thread.aiDrafts) && !showLiveAiCard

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

  const latestAttachments = useMemo(() => {
    if (!latestMessage) return []
    if (latestMessage.attachments && latestMessage.attachments.length > 0) {
      return latestMessage.attachments
    }
    if (latestMessage.attachment) {
      return [
        {
          filename: latestMessage.attachment.filename,
          sizeLabel: latestMessage.attachment.sizeLabel,
          size: 0
        }
      ]
    }
    return []
  }, [latestMessage])

  type AttUiState = {
    status: 'idle' | 'downloading' | 'cached' | 'offline' | 'error'
    progress: number
    error?: string
  }
  const [attStates, setAttStates] = useState<Record<string, AttUiState>>({})
  const [isOffline, setIsOffline] = useState<boolean>(
    () => typeof navigator !== 'undefined' && navigator.onLine === false
  )

  useEffect(() => {
    if (isDemoMode || !thread) return
    let cancelled = false
    const checkAll = async () => {
      const updates: Record<string, AttUiState> = {}
      for (const m of messages) {
        const list =
          m.attachments && m.attachments.length > 0
            ? m.attachments
            : m.attachment
              ? [{ filename: m.attachment.filename, sizeLabel: m.attachment.sizeLabel }]
              : []
        for (let i = 0; i < list.length; i++) {
          const att = list[i]
          const chipKey = `${m.id}-${i}-${att.filename}`
          const req: AttachmentDownloadRequest = {
            accountId: thread.accountId,
            threadId: thread.id,
            messageId: m.id,
            remoteMessageId: m.remoteId,
            remoteUid: m.remoteUid,
            remoteFolder: m.remoteFolder,
            attachmentId: 'id' in att ? att.id : undefined,
            remoteAttachmentId: 'remoteAttachmentId' in att ? att.remoteAttachmentId : undefined,
            partId: 'partId' in att ? att.partId : undefined,
            filename: att.filename,
            mimeType: 'mimeType' in att ? att.mimeType : undefined,
            size: 'size' in att ? att.size : undefined
          }
          const cached = await isAttachmentCached(req)
          if (cached) {
            updates[chipKey] = { status: 'cached', progress: 100 }
          }
        }
      }
      if (!cancelled && Object.keys(updates).length > 0) {
        setAttStates((prev) => ({ ...prev, ...updates }))
      }
    }
    void checkAll()
    return () => {
      cancelled = true
    }
  }, [isDemoMode, thread, messages])

  const handleAttachmentPress = async (
    m: MobileThreadItem['messages'][number],
    att: {
      id?: string
      partId?: string
      remoteAttachmentId?: string
      filename: string
      size?: number
      sizeLabel: string
      mimeType?: string
    },
    aIdx: number,
    forceShare = false
  ) => {
    const chipKey = `${m.id}-${aIdx}-${att.filename}`
    const current = attStates[chipKey]
    if (current?.status === 'downloading') return

    void Haptics.selectionAsync()

    if (isDemoMode) {
      showToast(`Previewing ${att.filename} (Demo mode)`, undefined, 2200)
      return
    }

    const req: AttachmentDownloadRequest = {
      accountId: thread.accountId,
      threadId: thread.id,
      messageId: m.id,
      remoteMessageId: m.remoteId,
      remoteUid: m.remoteUid,
      remoteFolder: m.remoteFolder,
      attachmentId: att.id,
      remoteAttachmentId: att.remoteAttachmentId,
      partId: att.partId,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size
    }

    const cached = current?.status === 'cached' || (await isAttachmentCached(req))
    const offlineNow = isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false)
    if (!cached && offlineNow) {
      setAttStates((prev) => ({
        ...prev,
        [chipKey]: { status: 'offline', progress: 0 }
      }))
      showToast('Available when online', undefined, 2200)
      return
    }

    setAttStates((prev) => ({
      ...prev,
      [chipKey]: { status: 'downloading', progress: cached ? 90 : 15 }
    }))

    try {
      const onProgress = (pct: number) => {
        setAttStates((prev) => ({
          ...prev,
          [chipKey]: { status: 'downloading', progress: pct }
        }))
      }
      const res = forceShare
        ? await shareCachedAttachment(req, onProgress)
        : await downloadAndOpenAttachment(req, onProgress)

      setIsOffline(false)
      setAttStates((prev) => ({
        ...prev,
        [chipKey]: { status: 'cached', progress: 100 }
      }))
      if (!res.ok && res.error) {
        showToast(res.error, undefined, 2800)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const looksOffline = /network|offline|failed to fetch|could not reach|timed out|abort|unable to resolve host/i.test(
        msg
      )
      if (looksOffline && !cached) {
        setIsOffline(true)
        setAttStates((prev) => ({
          ...prev,
          [chipKey]: { status: 'offline', progress: 0 }
        }))
        showToast('Available when online', undefined, 2400)
      } else {
        setAttStates((prev) => ({
          ...prev,
          [chipKey]: { status: 'error', progress: 0, error: msg }
        }))
        showToast(`Could not open ${att.filename}: ${msg}`, undefined, 3200)
      }
    }
  }

  const openCompose = (mode: 'Reply' | 'Reply All' | 'Forward', customBody?: string) => {
    const inReplyTo = latestMessage?.messageIdHeader || ''
    if (mode === 'Forward') {
      const forwardAttsPayload =
        latestMessage && latestAttachments.length > 0
          ? JSON.stringify(
              latestAttachments.map((att) => ({
                accountId: thread.accountId,
                threadId: thread.id,
                messageId: latestMessage.id,
                remoteMessageId: latestMessage.remoteId,
                remoteUid: latestMessage.remoteUid,
                remoteFolder: latestMessage.remoteFolder,
                attachmentId: 'id' in att ? att.id : undefined,
                remoteAttachmentId: 'remoteAttachmentId' in att ? att.remoteAttachmentId : undefined,
                partId: 'partId' in att ? att.partId : undefined,
                filename: att.filename,
                mimeType: ('mimeType' in att && att.mimeType) || 'application/octet-stream',
                size: ('size' in att && typeof att.size === 'number' ? att.size : 0)
              }))
            )
          : undefined
      router.push({
        pathname: '/compose',
        params: {
          threadId: thread.id,
          mode: 'Forward',
          subject: formatForwardSubject(thread.subject),
          body: customBody ?? buildForwardedBody(thread.subject, latestMessage),
          inReplyTo,
          ...(forwardAttsPayload ? { forwardAttachments: forwardAttsPayload } : {})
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
            router.back()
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
          onPress={() => router.back()}
          accessibilityLabel="Back to inbox"
          style={styles.iconBtn}
        >
          <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
        </Pressable>

        <View style={styles.topActions}>
          <Pressable
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
              markThreadRead(thread.id, false)
              router.back()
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
                router.back()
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
                router.back()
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
                router.back()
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

        {/* Collapsible Message Stack */}
        {messages.map((m, idx) => {
          const isLatest = idx === messages.length - 1
          const isExpanded = expandedIds[m.id] ?? isLatest
          const detailsOpen = Boolean(expandedDetailsIds[m.id])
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
                <Text style={[styles.timeText, { color: theme.textMuted }]}>{m.timeLabel}</Text>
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

              {m.bodyHtml && m.bodyHtml.trim().length > 0 ? (
                <SandboxedEmailView html={m.bodyHtml} themeId={themeId} />
              ) : (
                <Text style={[styles.bodyText, { color: theme.textPrimary }]}>{m.body}</Text>
              )}

              {msgAttachments.length > 0 && (
                <View style={styles.attList}>
                  {msgAttachments.map((att, aIdx) => {
                    const chipKey = `${m.id}-${aIdx}-${att.filename}`
                    const state = attStates[chipKey]
                    const isDownloading = state?.status === 'downloading'
                    const isCached = state?.status === 'cached'
                    const isOfflineUncached = !isCached && (state?.status === 'offline' || isOffline)
                    const isError = state?.status === 'error'
                    const progress = Math.max(0, Math.min(100, Math.round(state?.progress ?? 0)))
                    const circumference = 2 * Math.PI * 11
                    const strokeDashoffset = circumference * (1 - progress / 100)
                    const lowerName = att.filename.toLowerCase()
                    const lowerMime = (
                      'mimeType' in att && typeof att.mimeType === 'string' ? att.mimeType : ''
                    ).toLowerCase()
                    const isImage =
                      lowerMime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|tiff?)$/.test(lowerName)
                    const isPdfOrDoc =
                      lowerMime.includes('pdf') || /\.(pdf|docx?|xlsx?|pptx?|txt|csv)$/.test(lowerName)
                    const opensDirectly = canOpenAttachmentDirectly(att.filename)

                    return (
                      <Pressable
                        key={`${m.id}-att-${aIdx}-${att.filename}`}
                        disabled={isOfflineUncached || isDownloading}
                        onPress={() => void handleAttachmentPress(m, att, aIdx, false)}
                        onLongPress={() => {
                          if (!isOfflineUncached && !isDownloading) {
                            void handleAttachmentPress(m, att, aIdx, true)
                          }
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isOfflineUncached
                            ? `${att.filename}, available when online`
                            : isDownloading
                              ? `Downloading ${att.filename}, ${progress} percent`
                              : `Open attachment ${att.filename}`
                        }
                        accessibilityState={{ disabled: isOfflineUncached || isDownloading }}
                        style={({ pressed }) => [
                          styles.attChip,
                          {
                            backgroundColor: theme.bgElevated,
                            borderColor: isError ? theme.danger : theme.borderSubtle,
                            opacity: isOfflineUncached ? 0.55 : pressed ? 0.85 : 1
                          }
                        ]}
                      >
                        <View style={styles.attLeft}>
                          {isImage ? (
                            <ImageIcon size={20} color="#84d7af" />
                          ) : isPdfOrDoc ? (
                            <FileText size={20} color={theme.accentText} />
                          ) : (
                            <Paperclip size={18} color={theme.accentText} />
                          )}
                          <View style={styles.attMeta}>
                            <Text numberOfLines={1} style={[styles.attName, { color: theme.textPrimary }]}>
                              {att.filename}
                            </Text>
                            <View style={styles.attSubRow}>
                              <Text style={[styles.attSize, { color: theme.textMuted }]}>
                                {att.sizeLabel}
                              </Text>
                              {isDownloading && (
                                <>
                                  <Text style={[styles.attSize, { color: theme.textMuted }]}>·</Text>
                                  <Text style={[styles.attStatus, { color: theme.accentText }]}>
                                    Downloading…
                                  </Text>
                                </>
                              )}
                              {isOfflineUncached && (
                                <>
                                  <Text style={[styles.attSize, { color: theme.textMuted }]}>·</Text>
                                  <Text style={[styles.attStatus, { color: theme.textMuted }]}>
                                    Available when online
                                  </Text>
                                </>
                              )}
                              {isError && (
                                <>
                                  <Text style={[styles.attSize, { color: theme.textMuted }]}>·</Text>
                                  <Text style={[styles.attStatus, { color: theme.danger }]}>
                                    Tap to retry
                                  </Text>
                                </>
                              )}
                            </View>
                          </View>
                        </View>

                        <View style={styles.attRight}>
                          {isDownloading ? (
                            <View style={styles.progressRingWrap}>
                              <Svg width={28} height={28} viewBox="0 0 28 28">
                                <Circle
                                  cx={14}
                                  cy={14}
                                  r={11}
                                  stroke={theme.borderSubtle}
                                  strokeWidth={2.5}
                                  fill="none"
                                />
                                <Circle
                                  cx={14}
                                  cy={14}
                                  r={11}
                                  stroke={theme.accentText}
                                  strokeWidth={2.5}
                                  fill="none"
                                  strokeDasharray={`${circumference}`}
                                  strokeDashoffset={strokeDashoffset}
                                  strokeLinecap="round"
                                  rotation={-90}
                                  origin="14, 14"
                                />
                              </Svg>
                              <Text style={[styles.progressPct, { color: theme.accentText }]}>
                                {progress}
                              </Text>
                            </View>
                          ) : isOfflineUncached ? (
                            <WifiOff size={18} color={theme.textMuted} />
                          ) : isCached ? (
                            opensDirectly ? (
                              <ExternalLink size={18} color={theme.textSecondary} />
                            ) : (
                              <Share2 size={18} color={theme.textSecondary} />
                            )
                          ) : opensDirectly ? (
                            <Download size={18} color={theme.textSecondary} />
                          ) : (
                            <Share2 size={18} color={theme.textSecondary} />
                          )}
                        </View>
                      </Pressable>
                    )
                  })}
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

      {/* Sticky Bottom Quick Reply Bar */}
      <View
        style={[
          styles.quickReplyBar,
          {
            backgroundColor: theme.bgNavBar,
            borderTopColor: theme.borderSubtle,
            paddingBottom: Math.max(10, insets.bottom + 4)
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
          accessibilityLabel={
            latestAttachments.length > 0 ? 'Forward with attachments' : 'Forward'
          }
          style={styles.iconBtn}
        >
          <Forward size={20} color={theme.textSecondary} />
          {latestAttachments.length > 0 && (
            <View style={[styles.forwardAttBadge, { backgroundColor: theme.accentBtn }]}>
              <Paperclip size={10} color={theme.onPrimary} />
            </View>
          )}
        </Pressable>
      </View>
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
    gap: 8
  },
  attChip: {
    width: '100%',
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1
  },
  attLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0
  },
  attMeta: {
    flex: 1,
    minWidth: 0
  },
  attSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 1
  },
  attName: { fontSize: 13.5, fontWeight: '600' },
  attSize: { fontSize: 11.5 },
  attStatus: { fontSize: 11.5, fontWeight: '600' },
  attRight: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center'
  },
  progressRingWrap: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center'
  },
  progressPct: {
    position: 'absolute',
    fontSize: 9,
    fontWeight: '700'
  },
  forwardAttBadge: {
    position: 'absolute',
    top: 7,
    right: 7,
    width: 16,
    height: 16,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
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
    alignItems: 'center',
    justifyContent: 'center'
  },
  secondaryBtnText: { fontSize: 13.5, fontWeight: '600' },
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
