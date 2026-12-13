import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as DocumentPicker from 'expo-document-picker'
import * as Haptics from 'expo-haptics'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FileImage,
  FileText,
  List,
  Minimize2,
  Paperclip,
  Plus,
  Send,
  Sparkles,
  Trash2,
  X
} from 'lucide-react-native'
import { getThemeTokens, hexToRgba } from '@everybox/shared'
import { resizeImageFile } from '../modules/everybox-mail-native/src'
import {
  computeAttachmentBudget,
  formatBytesLabel,
  isCompressibleImage,
  type ComposeAttachmentItem
} from '../src/attachments/composeAttachments'
import { rewriteDraftAi } from '../src/ai/mobileAi'
import { getDraft, loadThreadMessages } from '../src/db/mobileDatabase'
import { useMobileStore } from '../src/store/useMobileStore'
import type { MobileThreadItem } from '../src/data/demoData'
import { AccountBadge } from '../src/components/AccountBadge'

type ToneKey = 'shorter' | 'warmer' | 'polish' | 'executive'
type NormalizedMode = 'new' | 'reply' | 'replyAll' | 'forward'

const TONE_REWRITES: Record<ToneKey, string> = {
  polish:
    "Hi Maya,\n\nSplitting the importer and the migration window makes complete sense — keeping the release freeze clean is the right call.\n\nI'll review section 3 this afternoon and leave inline comments before Thursday's 10:30 AM walkthrough.\n\nThanks,\nAlex",
  shorter:
    "Hi Maya,\n\nAgreed on splitting the importer and migration. I'll review section 3 today and share notes before Thursday at 10:30.\n\nThanks,\nAlex",
  warmer:
    "Hi Maya,\n\nReally appreciate you folding in the design and support feedback so quickly! Splitting the importer first feels like the calmest path.\n\nI'll review section 3 this afternoon and come ready for Thursday's 10:30 walkthrough.\n\nWarmly,\nAlex",
  executive:
    'Maya,\n\nApproved: ship importer first, defer migration two weeks past freeze. Section 3 feedback incoming today before Thursday 10:30.\n\nAlex'
}

function normalizeMode(raw?: string | null): NormalizedMode {
  const s = (raw || '').trim().toLowerCase()
  if (s === 'reply all' || s === 'replyall') return 'replyAll'
  if (s === 'reply') return 'reply'
  if (s === 'forward' || s === 'fwd') return 'forward'
  return 'new'
}

function formatModeLabel(mode: NormalizedMode): string {
  if (mode === 'reply') return 'Reply'
  if (mode === 'replyAll') return 'Reply All'
  if (mode === 'forward') return 'Forward'
  return 'New Message'
}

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

function computeTomorrowEightAm(): number {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(8, 0, 0, 0)
  return d.getTime()
}

function hasValidRecipientEmail(raw: string): boolean {
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .some((token) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(token) || /^[^\s@,;]+@[^\s@,;]+$/.test(token))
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

function deriveReplyRecipients(
  thread: MobileThreadItem,
  messages: MobileThreadItem['messages'],
  mode: NormalizedMode
): { to: string; cc: string } {
  if (mode === 'forward') return { to: '', cc: '' }
  const latestMessage = messages[messages.length - 1]
  const latestExternal = [...messages].reverse().find((m) => !m.isSelf) ?? latestMessage
  const primarySender = latestExternal?.fromEmail || thread.latestFrom.email

  if (mode !== 'replyAll') {
    return { to: primarySender, cc: '' }
  }

  const ownEmail = thread.accountEmail.trim().toLowerCase()
  const seen = new Set<string>()
  const toList: string[] = []
  const ccList: string[] = []

  const pushUnique = (target: string[], email?: string) => {
    const clean = (email || '').trim()
    if (!clean) return
    const lower = clean.toLowerCase()
    if (lower === ownEmail || seen.has(lower)) return
    seen.add(lower)
    target.push(clean)
  }

  pushUnique(toList, primarySender)
  for (const addr of latestMessage?.toAddresses ?? []) pushUnique(toList, addr.email)
  if (latestExternal && latestExternal !== latestMessage) {
    for (const addr of latestExternal.toAddresses ?? []) pushUnique(toList, addr.email)
  }
  for (const addr of latestMessage?.ccAddresses ?? []) pushUnique(ccList, addr.email)
  if (latestExternal && latestExternal !== latestMessage) {
    for (const addr of latestExternal.ccAddresses ?? []) pushUnique(ccList, addr.email)
  }

  return { to: toList.join(', '), cc: ccList.join(', ') }
}

export default function ComposerScreen() {
  // Any app, web page or email can open this screen with these params, so none of them may pick
  // the sending account or a recipient the user did not see: a reply names its thread, and the
  // account and recipient come from that thread.
  const params = useLocalSearchParams<{
    draftId?: string
    threadId?: string
    to?: string
    cc?: string
    bcc?: string
    subject?: string
    body?: string
    mode?: string
    inReplyTo?: string
    references?: string
    forwardAttachments?: string
  }>()
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const aiConfig = useMobileStore((s) => s.aiConfig)
  const accounts = useMobileStore((s) => s.accounts)
  const drafts = useMobileStore((s) => s.drafts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const saveLocalDraft = useMobileStore((s) => s.saveLocalDraft)
  const deleteLocalDraft = useMobileStore((s) => s.deleteLocalDraft)
  const sendComposedEmailWithUndo = useMobileStore((s) => s.sendComposedEmailWithUndo)
  const showToast = useMobileStore((s) => s.showToast)

  const theme = getThemeTokens(themeId)

  const existingDraft = useMemo(() => {
    if (!params.draftId) return null
    const fromStore = drafts.find((d) => d.id === params.draftId)
    if (fromStore) return fromStore
    if (isDemoMode) return null
    try {
      return getDraft(params.draftId)
    } catch {
      return null
    }
  }, [params.draftId, drafts, isDemoMode])

  const effectiveThreadId = existingDraft?.threadId || params.threadId
  const replyThread = useMobileStore((s) =>
    effectiveThreadId ? s.threads.find((t) => t.id === effectiveThreadId) : undefined
  )

  const replyMessages = useMemo(() => {
    if (!replyThread) return []
    if (isDemoMode || replyThread.messages.length > 0) return replyThread.messages
    try {
      return loadThreadMessages(replyThread.id)
    } catch {
      return []
    }
  }, [replyThread, isDemoMode])

  const mode = normalizeMode(existingDraft?.mode || params.mode)
  const latestReplyMsg = replyMessages[replyMessages.length - 1]

  const derivedRecipients = useMemo(() => {
    if (!replyThread) return { to: params.to || '', cc: params.cc || '' }
    return deriveReplyRecipients(replyThread, replyMessages, mode)
  }, [replyThread, replyMessages, mode, params.to, params.cc])

  const initialAccId =
    existingDraft?.accountId ||
    replyThread?.accountId ||
    (focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id) ||
    'acc-work'

  const initialSubject = (() => {
    if (existingDraft?.subject) return existingDraft.subject
    if (params.subject) return params.subject
    if (replyThread) {
      if (mode === 'forward') return formatForwardSubject(replyThread.subject)
      if (mode === 'reply' || mode === 'replyAll') return formatReplySubject(replyThread.subject)
    }
    return ''
  })()

  const initialBody = (() => {
    if (existingDraft) return existingDraft.bodyText
    if (params.body !== undefined && params.body !== '') return params.body
    if (replyThread) {
      if (mode === 'forward') return buildForwardedBody(replyThread.subject, latestReplyMsg)
      if (mode === 'reply' || mode === 'replyAll') return buildQuotedBody(latestReplyMsg)
    }
    return ''
  })()

  const initialTo = existingDraft ? existingDraft.toText : derivedRecipients.to
  const initialCc = existingDraft ? existingDraft.ccText : derivedRecipients.cc
  const initialBcc = existingDraft ? existingDraft.bccText : params.bcc || ''

  const effectiveInReplyTo =
    existingDraft?.inReplyTo ||
    params.inReplyTo ||
    (mode === 'reply' || mode === 'replyAll' ? latestReplyMsg?.messageIdHeader : undefined) ||
    undefined
  const effectiveReferences =
    existingDraft?.referencesHeader || params.references || effectiveInReplyTo || undefined

  const draftIdRef = useRef<string>(
    existingDraft?.id || params.draftId || `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  )
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const didMountRef = useRef(false)
  const closedOrSentRef = useRef(false)

  const [accountId, setAccountId] = useState(initialAccId)
  const [fromSheetOpen, setFromSheetOpen] = useState(false)
  const [toInput, setToInput] = useState(initialTo)
  const [ccInput, setCcInput] = useState(initialCc)
  const [bccInput, setBccInput] = useState(initialBcc)
  const [showCcBcc, setShowCcBcc] = useState(
    mode === 'replyAll' || Boolean(initialCc.trim()) || Boolean(initialBcc.trim())
  )
  const [subject, setSubject] = useState(initialSubject)
  const [body, setBody] = useState(initialBody)
  const [activeTone, setActiveTone] = useState<ToneKey | null>(null)
  const [rewriting, setRewriting] = useState(false)
  const [scheduled, setScheduled] = useState(false)
  const [draftStatus, setDraftStatus] = useState<'idle' | 'saving' | 'saved'>(
    existingDraft ? 'saved' : 'idle'
  )

  const initialAttachments = useMemo<ComposeAttachmentItem[]>(() => {
    if (existingDraft?.attachmentsJson) {
      try {
        const parsed = JSON.parse(existingDraft.attachmentsJson)
        if (Array.isArray(parsed)) return parsed as ComposeAttachmentItem[]
      } catch {
        // ignore corrupt draft JSON
      }
    }
    if (params.forwardAttachments) {
      try {
        const parsed = JSON.parse(params.forwardAttachments) as Array<{
          id: string
          filename: string
          mimeType?: string
          sizeBytes?: number
          localPath?: string | null
          included?: boolean
        }>
        if (Array.isArray(parsed)) {
          return parsed.map((item) => ({
            id: `fwd-${item.id}`,
            filename: item.filename || 'attachment',
            mimeType: item.mimeType || 'application/octet-stream',
            sizeBytes: Number(item.sizeBytes || 0),
            localPath: item.localPath ?? null,
            sourceAttachmentId: item.id,
            source: 'forwarded' as const,
            included: item.included !== false
          }))
        }
      } catch {
        // ignore invalid route param
      }
    }
    return []
  }, [existingDraft?.attachmentsJson, params.forwardAttachments])

  const [attachments, setAttachments] = useState<ComposeAttachmentItem[]>(initialAttachments)
  const [trayExpanded, setTrayExpanded] = useState(initialAttachments.length > 0)
  const [compressImages, setCompressImages] = useState(false)
  const [pickingFile, setPickingFile] = useState(false)
  const [compressing, setCompressing] = useState(false)

  const attachmentBudget = useMemo(() => computeAttachmentBudget(attachments), [attachments])
  const hasCompressibleImages = useMemo(
    () =>
      attachments.some(
        (a) => a.included && Boolean(a.localPath) && isCompressibleImage(a.filename, a.mimeType)
      ),
    [attachments]
  )

  const activeAccount = accounts.find((a) => a.id === accountId) || accounts[0]
  const modeLabel = replyThread ? formatModeLabel(mode) : 'New Message'
  const filledByLink =
    !replyThread && !existingDraft && Boolean(params.to || params.subject || params.body)

  const hasDraftContent = Boolean(
    toInput.trim() ||
      ccInput.trim() ||
      bccInput.trim() ||
      subject.trim() ||
      body.trim() ||
      attachments.length > 0
  )

  const persistDraftNow = () => {
    if (!activeAccount || !hasDraftContent || closedOrSentRef.current) return
    saveLocalDraft({
      id: draftIdRef.current,
      accountId: activeAccount.id,
      threadId: replyThread?.id ?? effectiveThreadId ?? null,
      mode: replyThread ? formatModeLabel(mode) : null,
      toText: toInput,
      ccText: ccInput,
      bccText: bccInput,
      subject,
      bodyText: body,
      inReplyTo: effectiveInReplyTo ?? null,
      referencesHeader: effectiveReferences ?? null,
      attachmentsJson: attachments.length > 0 ? JSON.stringify(attachments) : undefined
    })
    setDraftStatus('saved')
  }

  // Debounced 600ms auto-save into SQLite via store
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true
      return
    }
    if (closedOrSentRef.current || !activeAccount) return

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)

    if (!hasDraftContent) {
      setDraftStatus('idle')
      return
    }

    setDraftStatus('saving')
    saveTimerRef.current = setTimeout(() => {
      persistDraftNow()
    }, 600)

    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [accountId, toInput, ccInput, bccInput, subject, body, attachments])

  const handleClose = () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (!hasDraftContent) {
      closedOrSentRef.current = true
      router.back()
      return
    }

    Alert.alert('Save draft?', 'Do you want to keep this message as a draft?', [
      { text: 'Keep editing', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          closedOrSentRef.current = true
          deleteLocalDraft(draftIdRef.current)
          router.back()
        }
      },
      {
        text: 'Save draft',
        onPress: () => {
          persistDraftNow()
          closedOrSentRef.current = true
          router.back()
        }
      }
    ])
  }

  const handleDiscardButton = () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (!hasDraftContent) {
      closedOrSentRef.current = true
      router.back()
      return
    }
    Alert.alert('Discard draft?', 'Your unsent message will be permanently removed.', [
      { text: 'Keep editing', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          closedOrSentRef.current = true
          deleteLocalDraft(draftIdRef.current)
          router.back()
        }
      }
    ])
  }

  const handleTone = async (tone: ToneKey) => {
    void Haptics.selectionAsync()
    setActiveTone(tone)
    if (isDemoMode) {
      setBody(TONE_REWRITES[tone])
      return
    }
    if (!body.trim()) {
      showToast('Write a draft first to rewrite its tone', undefined, 2000)
      return
    }
    setRewriting(true)
    try {
      const rewritten = await rewriteDraftAi(aiConfig, body, tone)
      setBody(rewritten)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), undefined, 2800)
    } finally {
      setRewriting(false)
    }
  }

  const handlePickFiles = async () => {
    if (pickingFile) return
    setPickingFile(true)
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true
      })
      if (result.canceled || !result.assets || result.assets.length === 0) return

      const added: ComposeAttachmentItem[] = []
      for (const asset of result.assets) {
        const filename = asset.name || 'attachment'
        const mimeType = asset.mimeType || 'application/octet-stream'
        let localPath = asset.uri
        let sizeBytes = Number(asset.size || 0)
        let compressed = false
        let originalLocalPath: string | undefined
        let originalSizeBytes: number | undefined

        if (compressImages && isCompressibleImage(filename, mimeType)) {
          try {
            const resized = await resizeImageFile(localPath, 1600, 82)
            if (
              resized &&
              resized.ok &&
              resized.localPath &&
              typeof resized.sizeBytes === 'number' &&
              (sizeBytes === 0 || resized.sizeBytes < sizeBytes)
            ) {
              originalLocalPath = localPath
              originalSizeBytes = sizeBytes
              localPath = resized.localPath
              sizeBytes = resized.sizeBytes
              compressed = true
            }
          } catch {
            // keep original if resize fails
          }
        }

        added.push({
          id: `pick-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          filename,
          mimeType,
          sizeBytes,
          localPath,
          source: 'picked',
          included: true,
          compressed,
          originalLocalPath,
          originalSizeBytes
        })
      }

      if (added.length > 0) {
        void Haptics.selectionAsync()
        setAttachments((prev) => [...prev, ...added])
        setTrayExpanded(true)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to pick file', undefined, 2600)
    } finally {
      setPickingFile(false)
    }
  }

  const handleToggleCompressImages = async (next: boolean) => {
    void Haptics.selectionAsync()
    setCompressImages(next)
    if (!next) {
      setAttachments((prev) =>
        prev.map((item) =>
          item.compressed && item.originalLocalPath
            ? {
                ...item,
                localPath: item.originalLocalPath,
                sizeBytes: item.originalSizeBytes ?? item.sizeBytes,
                compressed: false
              }
            : item
        )
      )
      return
    }

    setCompressing(true)
    try {
      const updated = await Promise.all(
        attachments.map(async (item) => {
          if (
            !item.included ||
            !item.localPath ||
            item.compressed ||
            !isCompressibleImage(item.filename, item.mimeType)
          ) {
            return item
          }
          try {
            const resized = await resizeImageFile(item.localPath, 1600, 82)
            if (
              resized &&
              resized.ok &&
              resized.localPath &&
              typeof resized.sizeBytes === 'number' &&
              (item.sizeBytes === 0 || resized.sizeBytes < item.sizeBytes)
            ) {
              return {
                ...item,
                originalLocalPath: item.localPath,
                originalSizeBytes: item.sizeBytes,
                localPath: resized.localPath,
                sizeBytes: resized.sizeBytes,
                compressed: true
              }
            }
          } catch {
            // keep original on native resize error
          }
          return item
        })
      )
      setAttachments(updated)
    } finally {
      setCompressing(false)
    }
  }

  const handleSend = () => {
    if (!activeAccount) return
    if (!hasValidRecipientEmail(toInput)) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      showToast('Enter a valid recipient email', undefined, 2600)
      return
    }
    if (attachmentBudget.isOverLimit) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      showToast(
        'Attachments exceed the 25 MB limit. Remove files or compress images.',
        undefined,
        3200
      )
      setTrayExpanded(true)
      return
    }

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    closedOrSentRef.current = true
    deleteLocalDraft(draftIdRef.current)

    const queuedAttachments = attachments
      .filter((a) => a.included)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        localPath: a.localPath,
        sourceAttachmentId: a.sourceAttachmentId
      }))

    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    sendComposedEmailWithUndo({
      accountId: activeAccount.id,
      to: toInput.trim(),
      cc: ccInput.trim() || undefined,
      bcc: bccInput.trim() || undefined,
      subject: subject.trim() || '(No subject)',
      body,
      inReplyTo: effectiveInReplyTo,
      references: effectiveReferences,
      sendAfter: scheduled ? computeTomorrowEightAm() : undefined,
      scheduledLabel: scheduled ? 'Tomorrow, 8:00 AM' : undefined,
      draftId: draftIdRef.current,
      attachments: queuedAttachments.length > 0 ? queuedAttachments : undefined
    })
    router.back()
  }

  if (!activeAccount) {
    return (
      <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
        <View
          style={[
            styles.fallbackBar,
            {
              paddingTop: insets.top + 4,
              backgroundColor: theme.bgMain,
              borderBottomColor: theme.borderSubtle
            }
          ]}
        >
          <Pressable
            onPress={() => router.back()}
            accessibilityLabel="Close composer"
            style={styles.iconBtn}
          >
            <ArrowLeft size={22} color={theme.textPrimary} strokeWidth={2.1} />
          </Pressable>
          <Text style={[styles.modeTitle, { color: theme.textPrimary }]}>Compose</Text>
        </View>
        <View style={styles.fallbackBody}>
          <Text style={{ color: theme.textSecondary, textAlign: 'center', fontSize: 15 }}>
            Connect an email account in Settings before composing.
          </Text>
          <Pressable
            onPress={() => router.back()}
            style={[styles.fallbackBtn, { backgroundColor: theme.bgElevated }]}
          >
            <Text style={[styles.fallbackBtnText, { color: theme.textPrimary }]}>Go Back</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bgMain }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Safe top inset + 3dp account-colored top accent hairline */}
      <View style={{ height: insets.top, backgroundColor: theme.bgMain }} />
      <View style={[styles.topHairline, { backgroundColor: activeAccount.color }]} />

      {/* Header */}
      <View
        style={[
          styles.header,
          {
            backgroundColor: hexToRgba(activeAccount.color, 0.10),
            borderBottomColor: theme.borderSubtle
          }
        ]}
      >
        <View style={styles.headerLeft}>
          <Pressable
            onPress={handleClose}
            accessibilityLabel="Close composer"
            style={styles.iconBtn}
          >
            <X size={21} color={theme.textPrimary} strokeWidth={2.2} />
          </Pressable>
          <Text style={[styles.modeTitle, { color: theme.textPrimary }]}>{modeLabel}</Text>
          {draftStatus !== 'idle' && (
            <Text style={[styles.savedLabel, { color: theme.textMuted }]}>
              {draftStatus === 'saving' ? 'Saving…' : 'Draft saved'}
            </Text>
          )}
        </View>

        <View style={styles.headerRight}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setScheduled((v) => !v)
            }}
            accessibilityLabel="Toggle schedule send"
            style={styles.iconBtn}
          >
            <Clock
              size={20}
              color={scheduled ? theme.accentText : theme.textSecondary}
              strokeWidth={2.1}
            />
          </Pressable>
          <Pressable
            onPress={handleSend}
            style={[styles.sendPill, { backgroundColor: theme.accentBtn }]}
          >
            <Send size={14} color={theme.onPrimary} strokeWidth={2.3} />
            <Text style={[styles.sendText, { color: theme.onPrimary }]}>
              {scheduled ? 'Schedule' : 'Send'}
            </Text>
          </Pressable>
        </View>
      </View>

      {filledByLink && (
        <Text
          style={[
            styles.linkNotice,
            { color: theme.textSecondary, borderBottomColor: theme.borderSubtle }
          ]}
        >
          Filled in from a link. Check who this goes to and what it says before you send it.
        </Text>
      )}

      {/* From Account Switcher */}
      <View
        style={[
          styles.fieldRow,
          { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
        ]}
      >
        <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>From</Text>
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setFromSheetOpen(true)
          }}
          style={[styles.fromBtn, { backgroundColor: theme.bgMain }]}
        >
          <View style={styles.fromBtnLeft}>
            <AccountBadge icon={activeAccount.icon} color={activeAccount.color} size="sm" />
            <Text style={[styles.fromName, { color: theme.textPrimary }]}>
              {activeAccount.name}
            </Text>
            <Text numberOfLines={1} style={[styles.fromEmail, { color: theme.textMuted }]}>
              {activeAccount.email}
            </Text>
          </View>
          <ChevronDown size={16} color={theme.textMuted} />
        </Pressable>
      </View>

      {/* To Field + Cc/Bcc Expand Toggle */}
      <View
        style={[
          styles.fieldRow,
          { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
        ]}
      >
        <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>To</Text>
        <TextInput
          value={toInput}
          onChangeText={setToInput}
          placeholder="Add recipients…"
          placeholderTextColor={theme.textMuted}
          keyboardType="email-address"
          autoCapitalize="none"
          style={[styles.toInput, { color: theme.textPrimary }]}
        />
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setShowCcBcc((v) => !v)
          }}
          accessibilityLabel={showCcBcc ? 'Hide Cc and Bcc' : 'Show Cc and Bcc'}
          hitSlop={8}
          style={styles.ccToggleBtn}
        >
          <Text style={[styles.ccToggleText, { color: theme.textMuted }]}>Cc/Bcc</Text>
          {showCcBcc ? (
            <ChevronUp size={14} color={theme.textMuted} />
          ) : (
            <ChevronDown size={14} color={theme.textMuted} />
          )}
        </Pressable>
      </View>

      {/* Expandable Cc & Bcc Fields */}
      {showCcBcc && (
        <>
          <View
            style={[
              styles.fieldRow,
              { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
            ]}
          >
            <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>Cc</Text>
            <TextInput
              value={ccInput}
              onChangeText={setCcInput}
              placeholder="Add Cc recipients…"
              placeholderTextColor={theme.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              style={[styles.toInput, { color: theme.textPrimary }]}
            />
          </View>
          <View
            style={[
              styles.fieldRow,
              { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
            ]}
          >
            <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>Bcc</Text>
            <TextInput
              value={bccInput}
              onChangeText={setBccInput}
              placeholder="Add Bcc recipients…"
              placeholderTextColor={theme.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              style={[styles.toInput, { color: theme.textPrimary }]}
            />
          </View>
        </>
      )}

      {/* Subject Field */}
      <View style={[styles.subjectRow, { borderBottomColor: theme.borderSubtle }]}>
        <TextInput
          value={subject}
          onChangeText={setSubject}
          placeholder="Subject"
          placeholderTextColor={theme.textMuted}
          style={[styles.subjectInput, { color: theme.textPrimary }]}
        />
      </View>

      {scheduled && (
        <View style={[styles.scheduleBanner, { backgroundColor: theme.accentSoft }]}>
          <View style={styles.scheduleLeft}>
            <Clock size={14} color={theme.accentText} />
            <Text style={[styles.scheduleText, { color: theme.accentText }]}>
              Scheduled · Tomorrow, 8:00 AM
            </Text>
          </View>
          <Pressable onPress={() => setScheduled(false)}>
            <Text style={[styles.clearLink, { color: theme.accentText }]}>Clear</Text>
          </Pressable>
        </View>
      )}

      {/* Body Canvas */}
      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={{ padding: 16, flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          value={body}
          onChangeText={setBody}
          placeholder="Write your message…"
          placeholderTextColor={theme.textMuted}
          multiline
          style={[styles.bodyInput, { color: theme.textPrimary }]}
        />
      </ScrollView>

      {/* AI Assist Quick-Tone Strip (cleanly hidden when AI is Off) */}
      {(isDemoMode || aiConfig.provider !== 'off') && (
        <View
          style={[
            styles.toneBar,
            { backgroundColor: theme.bgList, borderTopColor: theme.borderSubtle }
          ]}
        >
          <Sparkles size={15} color={theme.accentText} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {(
              [
                { key: 'shorter', label: 'Shorter' },
                { key: 'warmer', label: 'Warmer' },
                { key: 'polish', label: 'Polish' },
                { key: 'executive', label: 'Executive' }
              ] as const
            ).map((chip) => {
              const active = activeTone === chip.key
              return (
                <Pressable
                  key={chip.key}
                  disabled={rewriting}
                  onPress={() => void handleTone(chip.key)}
                  style={[
                    styles.toneChip,
                    {
                      backgroundColor: active ? theme.accentSoft : theme.bgElevated,
                      opacity: rewriting ? 0.6 : 1
                    }
                  ]}
                >
                  <Text
                    style={[
                      styles.toneChipText,
                      { color: active ? theme.accentText : theme.textPrimary }
                    ]}
                  >
                    {rewriting && active ? 'Rewriting…' : chip.label}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      )}

      {/* Expandable Attachment Tray */}
      {(trayExpanded || attachments.length > 0) && (
        <View
          style={[
            styles.attTray,
            { backgroundColor: theme.bgElevated, borderTopColor: theme.borderSubtle }
          ]}
        >
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setTrayExpanded((v) => !v)
            }}
            style={styles.attTrayHeader}
          >
            <View style={styles.attTrayHeaderLeft}>
              <Paperclip
                size={15}
                color={attachmentBudget.isOverLimit ? theme.danger : theme.accentText}
              />
              <Text style={[styles.attTrayTitle, { color: theme.textPrimary }]}>
                Attachments ({attachmentBudget.includedCount})
              </Text>
              <Text
                style={[
                  styles.attTrayBudgetText,
                  {
                    color: attachmentBudget.isOverLimit ? theme.danger : theme.textMuted
                  }
                ]}
              >
                {formatBytesLabel(attachmentBudget.totalBytes)} / 25 MB
              </Text>
            </View>
            {trayExpanded ? (
              <ChevronDown size={17} color={theme.textMuted} />
            ) : (
              <ChevronUp size={17} color={theme.textMuted} />
            )}
          </Pressable>

          {/* 25 MB Budget Bar */}
          <View style={[styles.budgetTrack, { backgroundColor: theme.bgMain }]}>
            <View
              style={[
                styles.budgetFill,
                {
                  width: `${attachmentBudget.percentUsed}%`,
                  backgroundColor: attachmentBudget.isOverLimit
                    ? theme.danger
                    : attachmentBudget.percentUsed > 80
                      ? theme.amber
                      : theme.accent
                }
              ]}
            />
          </View>

          {trayExpanded && (
            <View style={styles.attTrayBody}>
              {attachmentBudget.isOverLimit && (
                <Text style={[styles.overLimitWarning, { color: theme.danger }]}>
                  Over 25 MB send limit by{' '}
                  {formatBytesLabel(
                    Math.max(0, attachmentBudget.totalBytes - attachmentBudget.maxBytes)
                  )}
                  . Remove files or compress images before sending.
                </Text>
              )}

              <View style={styles.attTrayControls}>
                <Pressable
                  disabled={pickingFile}
                  onPress={() => void handlePickFiles()}
                  style={[
                    styles.addFileBtn,
                    { backgroundColor: theme.accentSoft, opacity: pickingFile ? 0.6 : 1 }
                  ]}
                >
                  <Plus size={14} color={theme.accentText} />
                  <Text style={[styles.addFileBtnText, { color: theme.accentText }]}>
                    {pickingFile ? 'Opening…' : 'Add File'}
                  </Text>
                </Pressable>

                {hasCompressibleImages && (
                  <View style={styles.compressRow}>
                    <Minimize2 size={14} color={theme.textSecondary} />
                    <Text style={[styles.compressLabel, { color: theme.textSecondary }]}>
                      {compressing ? 'Compressing…' : 'Resize images'}
                    </Text>
                    <Switch
                      value={compressImages}
                      disabled={compressing}
                      onValueChange={(v) => void handleToggleCompressImages(v)}
                      trackColor={{ false: theme.borderStrong, true: theme.accent }}
                      thumbColor="#ffffff"
                    />
                  </View>
                )}
              </View>

              {attachments.length > 0 && (
                <ScrollView
                  style={styles.attTrayList}
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={false}
                >
                  {attachments.map((item) => {
                    const isImg = isCompressibleImage(item.filename, item.mimeType)
                    return (
                      <View
                        key={item.id}
                        style={[
                          styles.attItemRow,
                          {
                            backgroundColor: theme.bgMain,
                            borderColor: theme.borderSubtle,
                            opacity: item.included ? 1 : 0.55
                          }
                        ]}
                      >
                        {isImg ? (
                          <FileImage size={16} color={theme.accentText} />
                        ) : (
                          <FileText size={16} color={theme.accentText} />
                        )}
                        <View style={styles.attItemMeta}>
                          <Text
                            numberOfLines={1}
                            style={[styles.attItemName, { color: theme.textPrimary }]}
                          >
                            {item.filename}
                          </Text>
                          <Text style={[styles.attItemSub, { color: theme.textMuted }]}>
                            {formatBytesLabel(item.sizeBytes)}
                            {item.source === 'forwarded' ? ' · Forwarded' : ''}
                            {item.compressed ? ' · Resized' : ''}
                          </Text>
                        </View>
                        {item.source === 'forwarded' ? (
                          <Switch
                            value={item.included}
                            onValueChange={(val) => {
                              void Haptics.selectionAsync()
                              setAttachments((prev) =>
                                prev.map((a) => (a.id === item.id ? { ...a, included: val } : a))
                              )
                            }}
                            trackColor={{ false: theme.borderStrong, true: theme.accent }}
                            thumbColor="#ffffff"
                          />
                        ) : (
                          <Pressable
                            onPress={() => {
                              void Haptics.selectionAsync()
                              setAttachments((prev) => prev.filter((a) => a.id !== item.id))
                            }}
                            accessibilityLabel={`Remove ${item.filename}`}
                            style={styles.attRemoveBtn}
                          >
                            <X size={16} color={theme.textMuted} />
                          </Pressable>
                        )}
                      </View>
                    )
                  })}
                </ScrollView>
              )}
            </View>
          )}
        </View>
      )}

      {/* Working IME-Docked Utility Bar */}
      <View
        style={[
          styles.fmtBar,
          {
            backgroundColor: theme.bgNavBar,
            borderTopColor: theme.borderSubtle,
            paddingBottom: Math.max(8, insets.bottom)
          }
        ]}
      >
        <View style={styles.fmtGroup}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              if (attachments.length === 0) {
                void handlePickFiles()
              } else {
                setTrayExpanded((v) => !v)
              }
            }}
            accessibilityLabel="Attach files"
            style={styles.fmtBtn}
          >
            <View style={styles.attachBtnInner}>
              <Paperclip
                size={18}
                color={
                  attachmentBudget.isOverLimit
                    ? theme.danger
                    : attachments.length > 0 || trayExpanded
                      ? theme.accentText
                      : theme.textSecondary
                }
              />
              {attachmentBudget.includedCount > 0 && (
                <View
                  style={[
                    styles.attachBadge,
                    {
                      backgroundColor: attachmentBudget.isOverLimit
                        ? theme.danger
                        : theme.accent
                    }
                  ]}
                >
                  <Text style={styles.attachBadgeText}>{attachmentBudget.includedCount}</Text>
                </View>
              )}
            </View>
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setBody((prev) => (prev.endsWith('\n') || prev.length === 0 ? `${prev}• ` : `${prev}\n• `))
            }}
            accessibilityLabel="Insert bullet point"
            style={styles.fmtBtn}
          >
            <List size={18} color={theme.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setShowCcBcc((v) => !v)
            }}
            accessibilityLabel="Toggle Cc and Bcc fields"
            style={styles.fmtPillBtn}
          >
            <Text
              style={[
                styles.fmtPillText,
                { color: showCcBcc ? theme.accentText : theme.textSecondary }
              ]}
            >
              Cc/Bcc
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setScheduled((v) => !v)
            }}
            accessibilityLabel="Toggle schedule send"
            style={styles.fmtBtn}
          >
            <Clock size={18} color={scheduled ? theme.accentText : theme.textSecondary} />
          </Pressable>
        </View>
        <Pressable
          onPress={handleDiscardButton}
          accessibilityLabel="Discard draft"
          style={styles.fmtBtn}
        >
          <Trash2 size={18} color={theme.textSecondary} />
        </Pressable>
      </View>

      {/* Send-From Account Switcher Bottom Sheet */}
      <Modal
        visible={fromSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setFromSheetOpen(false)}
      >
        <Pressable style={styles.scrim} onPress={() => setFromSheetOpen(false)}>
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.fromSheet,
              {
                backgroundColor: theme.bgElevated,
                paddingBottom: Math.max(20, insets.bottom + 12)
              }
            ]}
          >
            <Text style={[styles.sheetHeading, { color: theme.textPrimary }]}>Send from</Text>
            {accounts.map((acc) => {
              const selected = acc.id === activeAccount.id
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setAccountId(acc.id)
                    setFromSheetOpen(false)
                  }}
                  style={[
                    styles.accOption,
                    { backgroundColor: selected ? theme.bgSelected : 'transparent' }
                  ]}
                >
                  <AccountBadge icon={acc.icon} color={acc.color} size="md" />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.accOptName, { color: theme.textPrimary }]}>
                      {acc.name}
                    </Text>
                    <Text style={[styles.accOptEmail, { color: theme.textMuted }]}>
                      {acc.email}
                    </Text>
                  </View>
                  {selected && <Check size={18} color={theme.accentText} strokeWidth={2.4} />}
                </Pressable>
              )
            })}
          </Pressable>
        </Pressable>
      </Modal>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  fallbackBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingBottom: 4,
    borderBottomWidth: 1
  },
  fallbackBody: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
    gap: 14
  },
  fallbackBtn: {
    height: 44,
    paddingHorizontal: 18,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  fallbackBtnText: {
    fontSize: 14,
    fontWeight: '600'
  },
  topHairline: { height: 3, width: '100%' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderBottomWidth: 1
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 6 },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  modeTitle: { fontSize: 17, fontWeight: '700' },
  savedLabel: { fontSize: 12, marginLeft: 6 },
  sendPill: {
    height: 40,
    paddingHorizontal: 16,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7
  },
  sendText: { fontSize: 14, fontWeight: '700' },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    minHeight: 52,
    gap: 10,
    borderBottomWidth: 1
  },
  fieldLabel: { width: 42, fontSize: 13, fontWeight: '600' },
  fromBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  fromBtnLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 },
  fromName: { fontSize: 13.5, fontWeight: '700' },
  fromEmail: { fontSize: 12.5, flex: 1 },
  toInput: { flex: 1, fontSize: 14.5, paddingVertical: 8 },
  ccToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 6
  },
  ccToggleText: {
    fontSize: 12,
    fontWeight: '600'
  },
  linkNotice: {
    fontSize: 12.5,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  subjectRow: { paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1 },
  subjectInput: { fontSize: 16, fontWeight: '700' },
  scheduleBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 9
  },
  scheduleLeft: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scheduleText: { fontSize: 12.5, fontWeight: '700' },
  clearLink: { fontSize: 12.5, fontWeight: '700', textDecorationLine: 'underline' },
  bodyScroll: { flex: 1 },
  bodyInput: { flex: 1, fontSize: 15, lineHeight: 24, textAlignVertical: 'top' },
  toneBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: 1
  },
  toneChip: { paddingHorizontal: 13, paddingVertical: 7, borderRadius: 999 },
  toneChipText: { fontSize: 13, fontWeight: '600' },
  fmtBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingTop: 4,
    borderTopWidth: 1
  },
  fmtGroup: { flexDirection: 'row', alignItems: 'center' },
  fmtBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  fmtPillBtn: {
    height: 48,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  fmtPillText: { fontSize: 13, fontWeight: '700' },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' },
  fromSheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 16,
    paddingTop: 18
  },
  sheetHeading: { fontSize: 16, fontWeight: '700', marginBottom: 12, paddingHorizontal: 6 },
  accOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: 12,
    marginBottom: 4
  },
  accOptName: { fontSize: 14.5, fontWeight: '700' },
  accOptEmail: { fontSize: 12.5, marginTop: 1 },
  attTray: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8
  },
  attTrayHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4
  },
  attTrayHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  attTrayTitle: { fontSize: 13, fontWeight: '700' },
  attTrayBudgetText: { fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  budgetTrack: {
    height: 4,
    borderRadius: 999,
    overflow: 'hidden',
    marginTop: 4
  },
  budgetFill: {
    height: '100%',
    borderRadius: 999
  },
  attTrayBody: {
    marginTop: 8,
    gap: 8
  },
  overLimitWarning: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17
  },
  attTrayControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  addFileBtn: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  addFileBtnText: { fontSize: 12.5, fontWeight: '700' },
  compressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  compressLabel: { fontSize: 12, fontWeight: '600' },
  attTrayList: {
    maxHeight: 156
  },
  attItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 6
  },
  attItemMeta: { flex: 1, minWidth: 0 },
  attItemName: { fontSize: 13, fontWeight: '600' },
  attItemSub: { fontSize: 11.5, marginTop: 1 },
  attRemoveBtn: {
    width: 36,
    height: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  attachBtnInner: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center'
  },
  attachBadge: {
    position: 'absolute',
    top: -6,
    right: -8,
    minWidth: 16,
    height: 16,
    borderRadius: 999,
    paddingHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center'
  },
  attachBadgeText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '800'
  }
})
