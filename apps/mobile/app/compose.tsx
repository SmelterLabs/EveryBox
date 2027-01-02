import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { takeCompose } from '../src/data/composeHandoff'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import {
  ArrowLeft,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  Image as ImageIcon,
  List,
  Paperclip,
  Send,
  Sparkles,
  Trash2,
  X
} from 'lucide-react-native'
import { buildHoldTitle, getLocalTimeZone, getThemeTokens, hexToRgba, keptMessages, stripHiddenCharacters, type AvailabilitySlot } from '@everybox/shared'
import { rewriteDraftAi } from '../src/ai/mobileAi'
import { getDraft, loadThreadMessages } from '../src/db/mobileDatabase'
import { useMobileStore } from '../src/store/useMobileStore'
import { useWorkflowStore } from '../src/store/useWorkflowStore'
import type { MobileThreadItem } from '../src/data/demoData'
import { AccountBadge } from '../src/components/AccountBadge'
import {
  AttachmentStrip,
  RecipientSuggestions,
  ScheduleSendSheet,
  SnippetPickerSheet,
  useRecipientSuggestions
} from '../src/components/compose/ComposeExtras'
import { AvailabilityPickerSheet } from '../src/components/compose/AvailabilityPickerSheet'
import { SnippetManagerSheet } from '../src/components/SettingsSheets'
import {
  attachReceivedFile,
  canDownloadAttachments,
  discardPickedFiles,
  pickFilesToAttach
} from '../src/data/attachmentFiles'
import {
  attachmentLimitBytes,
  attachmentLimitError,
  buildInitialComposeBody,
  completeRecipient,
  composeReplyHeaders,
  draftSendProblem,
  findDraftMessage,
  formatScheduleLabel,
  hasRichHtmlDraft,
  insertAtCursor,
  isMessageEmpty,
  isPlainAddress,
  answerRecipients,
  linkRecipients,
  messageToAnswer,
  recipientsIn,
  scheduleTimeError,
  splitQuotedText,
  type ComposeMode,
  type OutgoingAttachment,
  type SourceDraftRef
} from '../src/data/composeLogic'
import { useExtrasStore } from '../src/store/useExtrasStore'

type ToneKey = 'shorter' | 'warmer' | 'polish' | 'executive'
type NormalizedMode = ComposeMode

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
  const latestExternal = messageToAnswer(messages, thread.accountEmail)
  const answered = latestExternal ? answerRecipients(latestExternal, thread.accountEmail) : [thread.latestFrom]

  if (mode !== 'replyAll') {
    return { to: answered.map((p) => p.email).join(', '), cc: '' }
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

  for (const addr of answered) pushUnique(toList, addr.email)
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
  // Any app, web page or email can open this screen with these params, so there is none for the
  // sending account, Cc, Bcc or the message being answered: a reply names its thread, and all of that
  // comes from the thread. What a link did fill in is marked as such on the screen.
  const params = useLocalSearchParams<{
    draftId?: string
    sourceDraftThreadId?: string
    sourceDraftMessageId?: string
    threadId?: string
    to?: string
    subject?: string
    body?: string
    mode?: string
  }>()
  // The account and text a screen inside the app opened this one with, handed over in memory and read once
  const [offered] = useState(() => takeCompose())
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const aiConfig = useMobileStore((s) => s.aiConfig)
  const accounts = useMobileStore((s) => s.accounts)
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const drafts = useMobileStore((s) => s.drafts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const createSchedulingHolds = useWorkflowStore((s) => s.createSchedulingHolds)
  const releaseSchedulingHolds = useWorkflowStore((s) => s.releaseSchedulingHolds)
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

  const sourceDraftThread = useMobileStore((s) =>
    params.sourceDraftThreadId ? s.threads.find((t) => t.id === params.sourceDraftThreadId) : undefined
  )
  const sourceDraftMessages = useMemo(() => {
    if (!sourceDraftThread) return []
    if (isDemoMode || sourceDraftThread.messages.length > 0) return sourceDraftThread.messages
    try {
      return loadThreadMessages(sourceDraftThread.id)
    } catch {
      return []
    }
  }, [sourceDraftThread, isDemoMode])
  const sourceDraftMsg = useMemo(() => {
    if (!sourceDraftThread || sourceDraftMessages.length === 0) return undefined
    if (params.sourceDraftMessageId) {
      const hit = sourceDraftMessages.find((m) => m.id === params.sourceDraftMessageId)
      if (hit) return hit
    }
    return findDraftMessage(sourceDraftThread.folderRole, sourceDraftMessages)
  }, [sourceDraftThread, sourceDraftMessages, params.sourceDraftMessageId])
  const sourceDraftIsReply = Boolean(sourceDraftThread && sourceDraftMessages.length > 1)
  const sourceDraftHasRichHtml = Boolean(sourceDraftMsg && hasRichHtmlDraft(sourceDraftMsg.bodyHtml))

  const effectiveThreadId =
    existingDraft?.threadId || (sourceDraftIsReply ? sourceDraftThread?.id : undefined) || params.threadId
  const replyThread = useMobileStore((s) =>
    effectiveThreadId ? s.threads.find((t) => t.id === effectiveThreadId) : undefined
  )

  // Without what is in Trash, so that is neither answered, quoted nor forwarded
  const replyMessages = useMemo(() => {
    if (!replyThread) return []
    if (isDemoMode) return keptMessages(replyThread.messages)
    try {
      // A reply sent a moment ago is only in the thread itself until the next sync
      const stored = loadThreadMessages(replyThread.id)
      return keptMessages([...stored, ...replyThread.messages.filter((m) => !stored.some((s) => s.id === m.id))])
    } catch {
      return keptMessages(replyThread.messages)
    }
  }, [replyThread, isDemoMode])

  const mode = normalizeMode(existingDraft?.mode || (sourceDraftIsReply ? 'reply' : params.mode))
  const latestReplyMsg = replyMessages[replyMessages.length - 1]

  const derivedRecipients = useMemo(() => {
    if (!replyThread) return { to: linkRecipients(params.to), cc: '' }
    return deriveReplyRecipients(replyThread, replyMessages, mode)
  }, [replyThread, replyMessages, mode, params.to])

  const initialAccId =
    existingDraft?.accountId ||
    sourceDraftThread?.accountId ||
    replyThread?.accountId ||
    accounts.find((a) => a.id === offered.accountId && a.isEnabled)?.id ||
    (focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id) ||
    'acc-work'

  const initialSubject = (() => {
    if (existingDraft?.subject) return existingDraft.subject
    if (sourceDraftThread) return sourceDraftThread.subject || ''
    if (params.subject) return params.subject
    if (replyThread) {
      if (mode === 'forward') return formatForwardSubject(replyThread.subject)
      if (mode === 'reply' || mode === 'replyAll') return formatReplySubject(replyThread.subject)
    }
    return ''
  })()

  const initialBody = buildInitialComposeBody({
    mode,
    existingDraftBody: existingDraft ? existingDraft.bodyText : null,
    sourceDraftBody: sourceDraftMsg ? sourceDraftMsg.body || '' : null,
    offeredBody: offered.body,
    paramBody: params.body,
    quotedBody: replyThread ? buildQuotedBody(latestReplyMsg) : undefined,
    forwardedBody: replyThread ? buildForwardedBody(replyThread.subject, latestReplyMsg) : undefined
  })

  const initialTo = existingDraft
    ? existingDraft.toText
    : sourceDraftMsg
      ? (sourceDraftMsg.toAddresses ?? []).map((a) => a.email).filter(Boolean).join(', ')
      : derivedRecipients.to
  const initialCc = existingDraft
    ? existingDraft.ccText
    : sourceDraftMsg
      ? (sourceDraftMsg.ccAddresses ?? []).map((a) => a.email).filter(Boolean).join(', ')
      : derivedRecipients.cc
  const initialBcc = existingDraft
    ? existingDraft.bccText
    : sourceDraftMsg
      ? (sourceDraftMsg.bccAddresses ?? []).map((a) => a.email).filter(Boolean).join(', ')
      : ''

  const latestSourceExternal = sourceDraftIsReply
    ? [...sourceDraftMessages].reverse().find((m) => m.id !== sourceDraftMsg?.id && !m.isSelf)
    : undefined
  const initialReplyHeaders = composeReplyHeaders({
    mode,
    activeAccountId: initialAccId,
    existingDraftInReplyTo: existingDraft?.inReplyTo,
    existingDraftReferences: existingDraft?.referencesHeader,
    sourceDraftIsReply,
    sourceDraftThread,
    latestSourceExternalMessageId: latestSourceExternal?.messageIdHeader,
    replyThread,
    latestReplyMessageId: latestReplyMsg?.messageIdHeader
  })
  const effectiveInReplyTo = initialReplyHeaders.inReplyTo
  const effectiveReferences = initialReplyHeaders.references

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
  // When to send, or null for now
  const [scheduleAt, setScheduleAt] = useState<number | null>(null)
  const scheduled = scheduleAt !== null
  const [scheduleSheetOpen, setScheduleSheetOpen] = useState(false)
  const [attachments, setAttachments] = useState<OutgoingAttachment[]>(offered.attachments ?? [])
  const attachmentsRef = useRef<OutgoingAttachment[]>([])
  attachmentsRef.current = attachments
  // Each file with its place on the draft, by which it is found again when the message is sent
  const [keptDraftAttachments, setKeptDraftAttachments] = useState(() =>
    (sourceDraftMsg?.attachments ?? [])
      .map((a, index) => ({ ...a, index }))
      .filter((a) => !offered.keepAttachments || offered.keepAttachments.some((k) => k.index === a.index))
  )
  const initialSourceBodyRef = useRef(sourceDraftMsg?.body ?? '')
  const sourceDraftUnmodified =
    Boolean(sourceDraftMsg) &&
    toInput === initialTo &&
    ccInput === initialCc &&
    bccInput === initialBcc &&
    subject === initialSubject &&
    body === initialSourceBodyRef.current &&
    attachments.length === 0
  const preserveSourceDraftHtml = Boolean(
    sourceDraftMsg &&
      sourceDraftHasRichHtml &&
      body === initialSourceBodyRef.current
  )
  const [picking, setPicking] = useState(false)
  const [focusedField, setFocusedField] = useState<'to' | 'cc' | 'bcc' | null>(null)
  const [bodySelection, setBodySelection] = useState<{ start: number; end: number } | undefined>(undefined)
  const [snippetSheetOpen, setSnippetSheetOpen] = useState(false)
  const [availabilitySheetOpen, setAvailabilitySheetOpen] = useState(false)
  const [createdHoldBatches, setCreatedHoldBatches] = useState<Array<{ id: string; count: number }>>(() => {
    const restored = useWorkflowStore.getState().listDraftSchedulingHolds(draftIdRef.current, initialAccId)
    return restored
      .map((b) => ({ id: b.id, count: b.slots.filter((s) => s.status === 'held').length }))
      .filter((b) => b.count > 0)
  })
  const [releasingHolds, setReleasingHolds] = useState(false)
  const [snippetManagerOpen, setSnippetManagerOpen] = useState(false)
  const snippets = useExtrasStore((s) => s.snippets)
  const ensureExtrasLoaded = useExtrasStore((s) => s.ensureLoaded)
  const ensureWorkflowLoaded = useWorkflowStore((s) => s.ensureLoaded)
  useEffect(() => ensureExtrasLoaded(), [ensureExtrasLoaded])
  useEffect(() => ensureWorkflowLoaded(), [ensureWorkflowLoaded])
  const [draftStatus, setDraftStatus] = useState<'idle' | 'saving' | 'saved'>(
    existingDraft ? 'saved' : 'idle'
  )

  const activeAccount = accounts.find((a) => a.id === accountId) || accounts[0]
  const calendarEnabledAccounts = useMemo(
    () => accounts.filter((a) => a.isEnabled && a.calendarEnabled !== false),
    [accounts]
  )
  const calendarEnabledEvents = useMemo(() => {
    const allowed = new Set(calendarEnabledAccounts.map((a) => a.id))
    return calendarEvents.filter((e) => allowed.has(e.accountId))
  }, [calendarEvents, calendarEnabledAccounts])
  const totalCreatedHolds = createdHoldBatches.reduce((sum, b) => sum + b.count, 0)
  const handleReleaseCreatedHolds = async () => {
    if (createdHoldBatches.length === 0 || releasingHolds) return
    setReleasingHolds(true)
    try {
      let releasedTotal = 0
      const remaining: Array<{ id: string; count: number }> = []
      for (const b of createdHoldBatches) {
        const res = await releaseSchedulingHolds(b.id)
        releasedTotal += res.releasedCount
        if (!res.ok) remaining.push({ id: b.id, count: Math.max(1, res.failedCount) })
      }
      setCreatedHoldBatches(remaining)
      if (remaining.length === 0) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        showToast(
          `Released ${releasedTotal} tentative ${releasedTotal === 1 ? 'hold' : 'holds'}`,
          undefined,
          3000
        )
      } else {
        showToast('Some calendar holds could not be released', undefined, 4000)
      }
    } catch {
      showToast('Could not release holds', undefined, 4000)
    } finally {
      setReleasingHolds(false)
    }
  }
  const modeLabel = sourceDraftMsg ? 'Draft' : replyThread ? formatModeLabel(mode) : 'New Message'
  const filledByLink =
    !existingDraft &&
    !sourceDraftMsg &&
    Boolean((!replyThread && params.to) || params.subject || (params.body && !offered.body))

  const hasDraftContent = Boolean(
    toInput.trim() || ccInput.trim() || bccInput.trim() || subject.trim() || body.trim()
  )

  const toSuggestions = useRecipientSuggestions(toInput, focusedField === 'to', activeAccount)
  const ccSuggestions = useRecipientSuggestions(ccInput, focusedField === 'cc', activeAccount)
  const bccSuggestions = useRecipientSuggestions(bccInput, focusedField === 'bcc', activeAccount)

  // Files are sent by the desktop, or by this device for a Google account; other accounts signed in
  // directly on the device cannot carry them yet
  const canAttach =
    isDemoMode || activeAccount?.provider === 'companion' || activeAccount?.provider === 'gmail'
  const attachLimit = attachmentLimitBytes(isDemoMode ? 'companion' : activeAccount?.provider)

  const sourceDraft: SourceDraftRef | undefined =
    sourceDraftThread && sourceDraftMsg
      ? {
          threadId: sourceDraftThread.id,
          messageId: sourceDraftMsg.id,
          preserveHtml: preserveSourceDraftHtml,
          keepAttachmentIds: keptDraftAttachments.map((a) => a.id).filter((attId): attId is string => Boolean(attId)),
          keepAttachments: keptDraftAttachments.map(({ index, filename, size }) => ({ index, filename, size }))
        }
      : undefined
  const draftProblem =
    sourceDraft && activeAccount && !isDemoMode
      ? draftSendProblem(activeAccount, sourceDraft, attachments.reduce((sum, f) => sum + f.size, 0))
      : null

  // The files of the message being forwarded. A saved forward created by an older version may still
  // name its message by Message-ID; otherwise fall back to the latest message in the thread.
  const [forwardedMsg] = useState(() =>
    mode !== 'forward' || isDemoMode
      ? undefined
      : (existingDraft?.inReplyTo
          ? replyMessages.find((m) => m.messageIdHeader === existingDraft.inReplyTo)
          : undefined) ?? latestReplyMsg
  )
  const [fetchingOriginals, setFetchingOriginals] = useState(Boolean(forwardedMsg?.attachments?.length))
  const fetchingOriginalsRef = useRef(Boolean(forwardedMsg?.attachments?.length))
  fetchingOriginalsRef.current = fetchingOriginals
  const [originalsProblem, setOriginalsProblem] = useState<string | null>(null)
  useEffect(() => {
    const files = forwardedMsg?.attachments ?? []
    if (!forwardedMsg || files.length === 0) {
      fetchingOriginalsRef.current = false
      return
    }
    fetchingOriginalsRef.current = true
    let closed = false
    const fetchOriginals = async () => {
      const source = accounts.find((a) => a.id === replyThread?.accountId)
      if (!canDownloadAttachments(source)) {
        throw new Error('files of this account cannot be sent from this device yet. Forward it from your computer to include them.')
      }
      const tooMuch = attachmentLimitError(files.map((f) => ({ size: f.size ?? 0 })), attachmentLimitBytes(source?.provider))
      if (tooMuch) throw new Error(tooMuch)
      for (const [index, f] of files.entries()) {
        const file = await attachReceivedFile({
          messageId: forwardedMsg.id,
          attachmentId: f.id,
          index,
          filename: f.filename,
          mimeType: f.mimeType
        })
        if (closed) return discardPickedFiles([file])
        setAttachments((prev) => [...prev, file])
      }
    }
    void fetchOriginals()
      .catch((err) => {
        if (!closed) {
          setOriginalsProblem(`Not all files of the original are attached: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      .finally(() => {
        fetchingOriginalsRef.current = false
        if (!closed) setFetchingOriginals(false)
      })
    return () => {
      closed = true
    }
  }, [])

  const handleAttach = async (kind: 'any' | 'images') => {
    if (picking) return
    if (!canAttach) {
      showToast('This account cannot send attachments from this device yet. Send from your computer instead.', undefined, 4200)
      return
    }
    void Haptics.selectionAsync()
    setPicking(true)
    try {
      const picked = await pickFilesToAttach(kind)
      if (picked.length === 0) return
      const next = [...attachmentsRef.current, ...picked]
      const problem = attachmentLimitError(next, attachLimit)
      if (problem) {
        discardPickedFiles(picked)
        showToast(problem, undefined, 3600)
        return
      }
      setAttachments(next)
    } catch (err) {
      showToast(`Could not attach: ${err instanceof Error ? err.message : String(err)}`, undefined, 3600)
    } finally {
      setPicking(false)
    }
  }

  const removeAttachment = (uri: string) => {
    discardPickedFiles(attachmentsRef.current.filter((f) => f.uri === uri))
    setAttachments((prev) => prev.filter((f) => f.uri !== uri))
  }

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
      referencesHeader: effectiveReferences ?? null
    })
    setDraftStatus('saved')
  }

  // Debounced 600ms auto-save into SQLite via store
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true
      return
    }
    if (closedOrSentRef.current || !activeAccount || sourceDraftUnmodified) return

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
  }, [accountId, toInput, ccInput, bccInput, subject, body, sourceDraftUnmodified])

  const handleClose = () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (!hasDraftContent || sourceDraftUnmodified) {
      closedOrSentRef.current = true
      if (!hasDraftContent && createdHoldBatches.length > 0) {
        const orphanBatches = [...createdHoldBatches]
        setCreatedHoldBatches([])
        void Promise.allSettled(orphanBatches.map((b) => releaseSchedulingHolds(b.id)))
        showToast('Released tentative holds from empty draft', undefined, 2600)
      }
      discardPickedFiles(attachmentsRef.current)
      router.back()
      return
    }

    const holdSuffix =
      totalCreatedHolds > 0
        ? ' Discarding will also release your tentative calendar holds.'
        : ''
    const draftNote =
      (attachmentsRef.current.length > 0
        ? 'Do you want to keep this message as a draft? Attached files are not kept with a draft.'
        : 'Do you want to keep this message as a draft?') + holdSuffix
    Alert.alert('Save draft?', draftNote, [
      { text: 'Keep editing', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          closedOrSentRef.current = true
          const batchesToRelease = [...createdHoldBatches]
          setCreatedHoldBatches([])
          if (batchesToRelease.length > 0) {
            void Promise.allSettled(batchesToRelease.map((b) => releaseSchedulingHolds(b.id)))
            showToast('Draft discarded & tentative holds released', undefined, 3000)
          }
          deleteLocalDraft(draftIdRef.current, { preserveSchedulingHolds: true })
          discardPickedFiles(attachmentsRef.current)
          router.back()
        }
      },
      {
        text: 'Save draft',
        onPress: () => {
          persistDraftNow()
          closedOrSentRef.current = true
          discardPickedFiles(attachmentsRef.current)
          router.back()
        }
      }
    ])
  }

  const handleDiscardButton = () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    if (!hasDraftContent) {
      closedOrSentRef.current = true
      if (createdHoldBatches.length > 0) {
        const orphanBatches = [...createdHoldBatches]
        setCreatedHoldBatches([])
        void Promise.allSettled(orphanBatches.map((b) => releaseSchedulingHolds(b.id)))
        showToast('Released tentative holds from empty draft', undefined, 2600)
      }
      discardPickedFiles(attachmentsRef.current)
      router.back()
      return
    }
    const discardMsg =
      totalCreatedHolds > 0
        ? 'Your unsent message will be permanently removed and its tentative calendar holds will be released.'
        : 'Your unsent message will be permanently removed.'
    Alert.alert('Discard draft?', discardMsg, [
      { text: 'Keep editing', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          closedOrSentRef.current = true
          const batchesToRelease = [...createdHoldBatches]
          setCreatedHoldBatches([])
          if (batchesToRelease.length > 0) {
            void Promise.allSettled(batchesToRelease.map((b) => releaseSchedulingHolds(b.id)))
            showToast('Draft discarded & tentative holds released', undefined, 3000)
          }
          deleteLocalDraft(draftIdRef.current, { preserveSchedulingHolds: true })
          discardPickedFiles(attachmentsRef.current)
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
    // Only the person's own words are rewritten; the message quoted under them stays as it was written
    const { own, quoted } = splitQuotedText(body)
    if (!own.trim()) {
      showToast('Write a draft first to rewrite its tone', undefined, 2000)
      return
    }
    setRewriting(true)
    try {
      const rewritten = await rewriteDraftAi(aiConfig, own, tone)
      setBody(rewritten + quoted)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), undefined, 2800)
    } finally {
      setRewriting(false)
    }
  }

  const handleSend = (withoutText = false) => {
    if (!activeAccount) return
    if (fetchingOriginals || fetchingOriginalsRef.current) {
      showToast("Still getting the original's files. Try again in a moment.", undefined, 2600)
      return
    }
    const recipients = [toInput, ccInput, bccInput].map(recipientsIn)
    const unusable = recipients.flat().find((email) => !isPlainAddress(email, activeAccount.provider === 'imap'))
    if (recipients[0].length === 0 || unusable) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      showToast(unusable ? `This account cannot send to "${unusable}"` : 'Enter a valid recipient email', undefined, 2600)
      return
    }
    if (scheduleAt !== null) {
      const problem = scheduleTimeError(scheduleAt, Date.now())
      if (problem) {
        showToast(`${problem} Tap the clock to change it.`, undefined, 3600)
        return
      }
    }
    const sizeProblem = attachmentLimitError(attachments, attachLimit)
    if (sizeProblem || (attachments.length > 0 && !canAttach)) {
      showToast(sizeProblem || 'This account cannot send attachments from this device yet.', undefined, 3600)
      return
    }
    if (draftProblem) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      showToast(`Not sent. ${draftProblem}`, undefined, 6000)
      return
    }

    const hasFiles = attachments.length > 0 || keptDraftAttachments.length > 0
    if (!withoutText && isMessageEmpty(body) && mode !== 'forward' && !hasFiles && !preserveSourceDraftHtml) {
      Alert.alert('Send this message without any text?', 'You have not written anything in the message yet.', [
        { text: 'Cancel', style: 'cancel' },
        { text: scheduleAt !== null ? 'Schedule without text' : 'Send without text', onPress: () => handleSend(true) }
      ])
      return
    }

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    closedOrSentRef.current = true
    deleteLocalDraft(draftIdRef.current, { preserveSchedulingHolds: true })

    const outgoingReplyHeaders = composeReplyHeaders({
      mode,
      activeAccountId: activeAccount.id,
      existingDraftInReplyTo: existingDraft?.inReplyTo,
      existingDraftReferences: existingDraft?.referencesHeader,
      sourceDraftIsReply,
      sourceDraftThread,
      latestSourceExternalMessageId: latestSourceExternal?.messageIdHeader,
      replyThread,
      latestReplyMessageId: latestReplyMsg?.messageIdHeader
    })

    const holdBatchIds = createdHoldBatches.map((b) => b.id)
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    sendComposedEmailWithUndo({
      accountId: activeAccount.id,
      to: toInput.trim(),
      cc: ccInput.trim() || undefined,
      bcc: bccInput.trim() || undefined,
      subject: subject.trim() || '(No subject)',
      body,
      inReplyTo: outgoingReplyHeaders.inReplyTo,
      references: outgoingReplyHeaders.references,
      gmailThreadId: outgoingReplyHeaders.gmailThreadId,
      sendAfter: scheduleAt ?? undefined,
      scheduledLabel: scheduleAt !== null ? formatScheduleLabel(scheduleAt, Date.now()) : undefined,
      draftId: draftIdRef.current,
      attachments,
      ...(sourceDraft ? { sourceDraft } : {}),
      ...(holdBatchIds.length > 0 ? { schedulingHoldBatchIds: holdBatchIds } : {})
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
              setScheduleSheetOpen(true)
            }}
            accessibilityLabel={scheduled ? "Change send time" : "Send later"}
            style={styles.iconBtn}
          >
            <Clock
              size={20}
              color={scheduled ? theme.accentText : theme.textSecondary}
              strokeWidth={2.1}
            />
          </Pressable>
          <Pressable
            onPress={() => handleSend()}
            disabled={fetchingOriginals}
            accessibilityState={{ disabled: fetchingOriginals, busy: fetchingOriginals }}
            style={[
              styles.sendPill,
              { backgroundColor: theme.accentBtn, opacity: fetchingOriginals ? 0.65 : 1 }
            ]}
          >
            {fetchingOriginals ? (
              <ActivityIndicator size="small" color={theme.onPrimary} />
            ) : (
              <Send size={14} color={theme.onPrimary} strokeWidth={2.3} />
            )}
            <Text style={[styles.sendText, { color: theme.onPrimary }]}>
              {fetchingOriginals ? 'Attaching…' : scheduled ? 'Schedule' : 'Send'}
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
          onFocus={() => setFocusedField('to')}
          accessibilityLabel="To"
          autoCorrect={false}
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

      {focusedField === 'to' && (
        <RecipientSuggestions
          theme={theme}
          suggestions={toSuggestions}
          onPick={(email) => setToInput((prev) => completeRecipient(prev, email))}
        />
      )}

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
              onFocus={() => setFocusedField('cc')}
              accessibilityLabel="Cc"
              autoCorrect={false}
              placeholder="Add Cc recipients…"
              placeholderTextColor={theme.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              style={[styles.toInput, { color: theme.textPrimary }]}
            />
          </View>
          {focusedField === 'cc' && (
            <RecipientSuggestions
              theme={theme}
              suggestions={ccSuggestions}
              onPick={(email) => setCcInput((prev) => completeRecipient(prev, email))}
            />
          )}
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
              onFocus={() => setFocusedField('bcc')}
              accessibilityLabel="Bcc"
              autoCorrect={false}
              placeholder="Add Bcc recipients…"
              placeholderTextColor={theme.textMuted}
              keyboardType="email-address"
              autoCapitalize="none"
              style={[styles.toInput, { color: theme.textPrimary }]}
            />
          </View>
          {focusedField === 'bcc' && (
            <RecipientSuggestions
              theme={theme}
              suggestions={bccSuggestions}
              onPick={(email) => setBccInput((prev) => completeRecipient(prev, email))}
            />
          )}
        </>
      )}

      {/* Subject Field */}
      <View style={[styles.subjectRow, { borderBottomColor: theme.borderSubtle }]}>
        <TextInput
          value={subject}
          onChangeText={setSubject}
          onFocus={() => setFocusedField(null)}
          placeholder="Subject"
          placeholderTextColor={theme.textMuted}
          style={[styles.subjectInput, { color: theme.textPrimary }]}
        />
      </View>

      {scheduleAt !== null && (
        <View style={[styles.scheduleBanner, { backgroundColor: theme.accentSoft }]}>
          <Pressable
            onPress={() => setScheduleSheetOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Change send time"
            style={styles.scheduleLeft}
          >
            <Clock size={14} color={theme.accentText} />
            <Text style={[styles.scheduleText, { color: theme.accentText }]}>
              Sends {formatScheduleLabel(scheduleAt, Date.now())}
            </Text>
          </Pressable>
          <Pressable onPress={() => setScheduleAt(null)} accessibilityRole="button" hitSlop={8}>
            <Text style={[styles.clearLink, { color: theme.accentText }]}>Clear</Text>
          </Pressable>
        </View>
      )}

      {totalCreatedHolds > 0 && (
        <View style={[styles.scheduleBanner, { backgroundColor: theme.accentSoft }]}>
          <View style={styles.scheduleLeft}>
            <CalendarClock size={14} color={theme.accentText} />
            <Text style={[styles.scheduleText, { color: theme.accentText }]}>
              {totalCreatedHolds} tentative {totalCreatedHolds === 1 ? 'hold' : 'holds'} on calendar
            </Text>
          </View>
          <Pressable
            onPress={() => void handleReleaseCreatedHolds()}
            disabled={releasingHolds}
            accessibilityRole="button"
            hitSlop={8}
          >
            <Text style={[styles.clearLink, { color: theme.accentText, opacity: releasingHolds ? 0.5 : 1 }]}>
              {releasingHolds ? 'Releasing…' : 'Release'}
            </Text>
          </Pressable>
        </View>
      )}

      {(draftProblem || sourceDraftHasRichHtml) && (
        <Text
          style={[
            styles.linkNotice,
            { color: theme.textSecondary, borderBottomColor: theme.borderSubtle }
          ]}
        >
          {draftProblem ??
            (preserveSourceDraftHtml
              ? 'Formatted draft: original layout & inline images will be kept if you only change recipients or subject.'
              : `Draft text edited: message will send as plain text.${keptDraftAttachments.length > 0 ? ' The files below are still sent with it.' : ''}`)}
        </Text>
      )}

      {(fetchingOriginals || originalsProblem) && (
        <Text
          style={[
            styles.linkNotice,
            { color: theme.textSecondary, borderBottomColor: theme.borderSubtle }
          ]}
        >
          {originalsProblem ?? "Getting the original's files…"}
        </Text>
      )}

      {keptDraftAttachments.length > 0 && (
        <View style={[styles.keptAttStrip, { borderBottomColor: theme.borderSubtle }]}>
          {keptDraftAttachments.map((att, idx) => (
            <View
              key={att.id || `${att.filename}-${idx}`}
              style={[styles.keptAttChip, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}
            >
              <Paperclip size={13} color={theme.accentText} strokeWidth={2.1} />
              <Text numberOfLines={1} style={[styles.keptAttName, { color: theme.textPrimary }]}>
                {stripHiddenCharacters(att.filename)}
              </Text>
              <Text style={[styles.keptAttSize, { color: theme.textMuted }]}>{att.sizeLabel}</Text>
              <Pressable
                onPress={() =>
                  setKeptDraftAttachments((prev) => prev.filter((_, i) => i !== idx))
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${stripHiddenCharacters(att.filename)}`}
              >
                <X size={13} color={theme.textMuted} />
              </Pressable>
            </View>
          ))}
        </View>
      )}

      <AttachmentStrip theme={theme} files={attachments} maxBytes={attachLimit} onRemove={removeAttachment} />

      {/* Body Canvas */}
      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={{ padding: 16, flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          value={body}
          onChangeText={setBody}
          onFocus={() => setFocusedField(null)}
          onSelectionChange={(e) => setBodySelection(e.nativeEvent.selection)}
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
              setBody((prev) => (prev.endsWith('\n') || prev.length === 0 ? `${prev}• ` : `${prev}\n• `))
            }}
            accessibilityLabel="Insert bullet point"
            style={styles.fmtBtn}
          >
            <List size={18} color={theme.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => void handleAttach('any')}
            accessibilityLabel="Attach a file"
            style={[styles.fmtBtn, { opacity: canAttach ? 1 : 0.45 }]}
          >
            <Paperclip size={18} color={attachments.length > 0 ? theme.accentText : theme.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => void handleAttach('images')}
            accessibilityLabel="Attach a photo"
            style={[styles.fmtBtn, { opacity: canAttach ? 1 : 0.45 }]}
          >
            <ImageIcon size={18} color={theme.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setSnippetSheetOpen(true)
            }}
            accessibilityLabel="Insert a snippet"
            style={styles.fmtBtn}
          >
            <FileText size={18} color={theme.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setAvailabilitySheetOpen(true)
            }}
            accessibilityLabel="Share availability"
            style={styles.fmtBtn}
          >
            <CalendarClock size={18} color={availabilitySheetOpen ? theme.accentText : theme.textSecondary} />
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
              setScheduleSheetOpen(true)
            }}
            accessibilityLabel={scheduled ? "Change send time" : "Send later"}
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

      <ScheduleSendSheet
        visible={scheduleSheetOpen}
        theme={theme}
        current={scheduleAt}
        sentByDesktop={activeAccount.provider === 'companion'}
        onClose={() => setScheduleSheetOpen(false)}
        onPick={setScheduleAt}
      />
      <SnippetPickerSheet
        visible={snippetSheetOpen}
        theme={theme}
        snippets={snippets}
        onClose={() => setSnippetSheetOpen(false)}
        onPick={(snippet) => {
          const next = insertAtCursor(body, snippet.body, bodySelection)
          setBody(next.text)
          setBodySelection({ start: next.cursor, end: next.cursor })
        }}
        onManage={() => setSnippetManagerOpen(true)}
      />
      <AvailabilityPickerSheet
        visible={availabilitySheetOpen}
        theme={theme}
        events={calendarEnabledEvents}
        ownAccountEmails={calendarEnabledAccounts.map((a) => a.email).filter(Boolean)}
        focusAccountId={focusAccountId}
        focusAccountName={accounts.find((a) => a.id === focusAccountId)?.name}
        activeAccountId={activeAccount?.id}
        activeAccountName={activeAccount?.name}
        accountCount={calendarEnabledAccounts.length}
        subject={subject}
        recipients={recipientsIn(toInput)}
        onClose={() => setAvailabilitySheetOpen(false)}
        onCopy={(_text, holdWasEnabled) =>
          showToast(
            holdWasEnabled
              ? 'Availability copied (no calendar holds created — tap Insert & hold to place holds)'
              : 'Availability copied to clipboard',
            undefined,
            holdWasEnabled ? 4200 : 2200
          )
        }
        onInsert={async (
          text: string,
          slots: AvailabilitySlot[],
          holdOnCalendar: boolean,
          secondaryTimeZone?: string
        ) => {
          const next = insertAtCursor(body, text, bodySelection)
          setBody(next.text)
          setBodySelection({ start: next.cursor, end: next.cursor })
          if (holdOnCalendar && slots.length > 0 && activeAccount) {
            const recipients = recipientsIn(toInput)
            const holdTitle = buildHoldTitle(subject, recipients)
            const res = await createSchedulingHolds({
              accountId: activeAccount.id,
              threadId: replyThread?.id ?? null,
              draftKey: draftIdRef.current,
              sentAt: null,
              subject: subject || '',
              recipients,
              title: holdTitle,
              timeZone: getLocalTimeZone(),
              secondaryTimeZone: secondaryTimeZone || null,
              slots: slots.map((s) => ({ startAt: s.startAt, endAt: s.endAt }))
            })
            if (res.ok && res.batch && res.created > 0) {
              setCreatedHoldBatches((prev) => [...prev, { id: res.batch!.id, count: res.created }])
              if (res.failed === 0) {
                showToast(
                  `Inserted ${slots.length} ${slots.length === 1 ? 'time' : 'times'} & held ${res.created} on calendar`,
                  undefined,
                  3200
                )
              } else {
                showToast(
                  `Held ${res.created} of ${slots.length} times (${res.failed} could not be saved)`,
                  undefined,
                  4200
                )
              }
            } else {
              showToast(res.error || 'Inserted times, but calendar holds could not be created', undefined, 4000)
            }
          }
        }}
      />
      <SnippetManagerSheet visible={snippetManagerOpen} theme={theme} onClose={() => setSnippetManagerOpen(false)} />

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
                    if (acc.id !== activeAccount.id && createdHoldBatches.length > 0) {
                      const stale = [...createdHoldBatches]
                      const total = stale.reduce((sum, b) => sum + b.count, 0)
                      setCreatedHoldBatches([])
                      void Promise.allSettled(stale.map((b) => releaseSchedulingHolds(b.id)))
                      showToast(
                        `Released ${total} tentative ${total === 1 ? 'hold' : 'holds'} from previous account`,
                        undefined,
                        3500
                      )
                    }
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
  keptAttStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  keptAttChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1
  },
  keptAttName: { fontSize: 12.5, fontWeight: '600', maxWidth: 180 },
  keptAttSize: { fontSize: 11.5 },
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
  accOptEmail: { fontSize: 12.5, marginTop: 1 }
})
