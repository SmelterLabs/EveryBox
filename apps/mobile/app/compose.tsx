import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppState,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type AppStateStatus
} from 'react-native'
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Send,
  Sparkles,
  X
} from 'lucide-react-native'
import { getThemeTokens, hexToRgba } from '@everybox/shared'
import { rewriteDraftAi } from '../src/ai/mobileAi'
import {
  buildQuotedMessageBlock,
  buildReplyAllRecipients,
  buildReplySubject,
  combineBodyAndQuote,
  dedupeRecipients,
  isDraftMeaningful,
  parseRecipientTokens,
  validateRecipients,
  type LocalDraft,
  type LocalDraftMode
} from '../src/compose/composerUtils'
import { getDraftById, loadThreadMessages } from '../src/db/mobileDatabase'
import { isValidSingleEmail } from '../src/sync/mimeMessage'
import { useMobileStore } from '../src/store/useMobileStore'
import { AccountBadge } from '../src/components/AccountBadge'
import { RecipientChipInput } from '../src/components/RecipientChipInput'

type ToneKey = 'shorter' | 'warmer' | 'polish' | 'executive'
type SaveStatus = 'idle' | 'unsaved' | 'saving' | 'saved'

const AUTOSAVE_DEBOUNCE_MS = 600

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
  }>()
  const router = useRouter()
  const navigation = useNavigation()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const aiConfig = useMobileStore((s) => s.aiConfig)
  const accounts = useMobileStore((s) => s.accounts)
  const drafts = useMobileStore((s) => s.drafts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const saveDraft = useMobileStore((s) => s.saveDraft)
  const deleteDraft = useMobileStore((s) => s.deleteDraft)
  const sendComposedEmailWithUndo = useMobileStore((s) => s.sendComposedEmailWithUndo)
  const showToast = useMobileStore((s) => s.showToast)

  const theme = getThemeTokens(themeId)

  const existingDraft = useMemo<LocalDraft | null>(() => {
    if (!params.draftId) return null
    const fromStore = drafts.find((d) => d.id === params.draftId)
    if (fromStore) return fromStore
    if (!isDemoMode) {
      try {
        return getDraftById(params.draftId)
      } catch {
        return null
      }
    }
    return null
  }, [params.draftId, drafts, isDemoMode])

  const effectiveThreadId = existingDraft?.threadId ?? params.threadId
  const replyThread = useMobileStore((s) => s.threads.find((t) => t.id === effectiveThreadId))

  const initialSeed = useMemo(() => {
    if (existingDraft) {
      return {
        draftId: existingDraft.id,
        accountId: existingDraft.accountId,
        mode: existingDraft.mode,
        to: existingDraft.to,
        cc: existingDraft.cc,
        bcc: existingDraft.bcc,
        subject: existingDraft.subject,
        body: existingDraft.body,
        quotedText: existingDraft.quotedText,
        quotedPreview: existingDraft.quotedPreview,
        inReplyTo: existingDraft.inReplyTo,
        threadId: existingDraft.threadId ?? undefined,
        resumed: true
      }
    }

    const fallbackAccountId =
      replyThread?.accountId ||
      (focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id) ||
      'acc-work'
    const resolvedAccount =
      accounts.find((a) => a.id === fallbackAccountId) || accounts[0]
    const mode: LocalDraftMode =
      replyThread && (params.mode === 'Reply' || params.mode === 'Reply All' || params.mode === 'Forward')
        ? params.mode
        : 'New Message'

    let to: string[] = []
    let cc: string[] = []
    let bcc: string[] = []
    let subject = params.subject || ''
    let quotedText = ''
    let quotedPreview = ''
    let inReplyTo = params.inReplyTo || ''

    if (replyThread && (mode === 'Reply' || mode === 'Reply All' || mode === 'Forward')) {
      const threadMessages =
        isDemoMode || replyThread.messages.length > 0
          ? replyThread.messages
          : (() => {
              try {
                return loadThreadMessages(replyThread.id)
              } catch {
                return []
              }
            })()

      if (mode === 'Reply All') {
        const participants = buildReplyAllRecipients(
          replyThread,
          threadMessages,
          resolvedAccount?.email ?? replyThread.accountEmail
        )
        to = participants.to
        cc = participants.cc
      } else if (mode === 'Reply') {
        const latestExternal = [...threadMessages]
          .reverse()
          .find((m) => !m.isSelf && isValidSingleEmail(m.fromEmail))
        const target = latestExternal?.fromEmail || replyThread.latestFrom.email
        to = target ? [target] : []
      } else {
        to = []
      }

      subject = params.subject?.trim()
        ? params.subject
        : buildReplySubject(replyThread.subject, mode)

      const quote = buildQuotedMessageBlock(replyThread, threadMessages, mode)
      quotedText = quote.fullQuoteText
      quotedPreview = quote.previewLine
      inReplyTo = quote.inReplyTo || params.inReplyTo || ''
    } else {
      if (params.to) to = dedupeRecipients(parseRecipientTokens(params.to))
      if (params.cc) cc = dedupeRecipients(parseRecipientTokens(params.cc))
      if (params.bcc) bcc = dedupeRecipients(parseRecipientTokens(params.bcc))
    }

    return {
      draftId: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      accountId: fallbackAccountId,
      mode,
      to,
      cc,
      bcc,
      subject,
      body: params.body || '',
      quotedText,
      quotedPreview,
      inReplyTo,
      threadId: replyThread?.id,
      resumed: false
    }
    // Initialized once per mount / draftId / threadId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.draftId, params.threadId, params.mode])

  const draftIdRef = useRef(initialSeed.draftId)
  const persistedRef = useRef(initialSeed.resumed)
  const dirtyRef = useRef(false)
  const sentRef = useRef(false)
  const closingToastShownRef = useRef(false)
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const toInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null)
  const ccInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null)
  const bccInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null)

  const [accountId, setAccountId] = useState(initialSeed.accountId)
  const [fromSheetOpen, setFromSheetOpen] = useState(false)
  const [toChips, setToChips] = useState<string[]>(initialSeed.to)
  const [toInput, setToInput] = useState('')
  const [ccChips, setCcChips] = useState<string[]>(initialSeed.cc)
  const [ccInput, setCcInput] = useState('')
  const [bccChips, setBccChips] = useState<string[]>(initialSeed.bcc)
  const [bccInput, setBccInput] = useState('')
  const [ccBccExpanded, setCcBccExpanded] = useState(
    initialSeed.cc.length > 0 || initialSeed.bcc.length > 0
  )
  const [subject, setSubject] = useState(initialSeed.subject)
  const [body, setBody] = useState(initialSeed.body)
  const [quotedExpanded, setQuotedExpanded] = useState(initialSeed.mode === 'Forward')
  const [activeTone, setActiveTone] = useState<ToneKey | null>(null)
  const [rewriting, setRewriting] = useState(false)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(
    initialSeed.resumed ? 'saved' : 'idle'
  )
  const [submitError, setSubmitError] = useState<{
    field: 'to' | 'cc' | 'bcc'
    message: string
  } | null>(null)

  const activeAccount = accounts.find((a) => a.id === accountId) || accounts[0]
  const modeLabel = initialSeed.mode
  const filledByLink =
    !initialSeed.resumed && !replyThread && Boolean(params.to || params.subject || params.body)

  const buildCurrentDraft = useCallback((): LocalDraft => {
    const mergedTo = dedupeRecipients([...toChips, ...parseRecipientTokens(toInput)])
    const mergedCc = dedupeRecipients([...ccChips, ...parseRecipientTokens(ccInput)])
    const mergedBcc = dedupeRecipients([...bccChips, ...parseRecipientTokens(bccInput)])
    return {
      id: draftIdRef.current,
      accountId: activeAccount?.id || accountId,
      threadId: initialSeed.threadId ?? null,
      mode: modeLabel,
      to: mergedTo,
      cc: mergedCc,
      bcc: mergedBcc,
      subject,
      body,
      quotedText: initialSeed.quotedText,
      quotedPreview: initialSeed.quotedPreview,
      inReplyTo: initialSeed.inReplyTo,
      updatedAt: Date.now()
    }
  }, [
    toChips,
    toInput,
    ccChips,
    ccInput,
    bccChips,
    bccInput,
    activeAccount?.id,
    accountId,
    initialSeed.threadId,
    initialSeed.quotedText,
    initialSeed.quotedPreview,
    initialSeed.inReplyTo,
    modeLabel,
    subject,
    body
  ])

  const persistDraftNow = useCallback(
    (opts?: { showSavedToast?: boolean }): boolean => {
      if (sentRef.current) return false
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current)
        autosaveTimerRef.current = null
      }
      if (!dirtyRef.current) return false

      const draft = buildCurrentDraft()
      if (!isDraftMeaningful(draft)) {
        if (persistedRef.current) {
          deleteDraft(draft.id)
          persistedRef.current = false
        }
        dirtyRef.current = false
        setSaveStatus('idle')
        return false
      }

      setSaveStatus('saving')
      try {
        saveDraft(draft)
        persistedRef.current = true
        dirtyRef.current = false
        setSaveStatus('saved')
        if (opts?.showSavedToast && !closingToastShownRef.current) {
          closingToastShownRef.current = true
          showToast('Draft saved', undefined, 2200)
        }
        return true
      } catch {
        setSaveStatus('unsaved')
        return false
      }
    },
    [buildCurrentDraft, deleteDraft, saveDraft, showToast]
  )

  const persistDraftNowRef = useRef(persistDraftNow)
  persistDraftNowRef.current = persistDraftNow

  const markDirty = useCallback(() => {
    if (sentRef.current) return
    dirtyRef.current = true
    setSaveStatus('unsaved')
    setSubmitError(null)
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null
      persistDraftNowRef.current()
    }, AUTOSAVE_DEBOUNCE_MS)
  }, [])

  // Save immediately when the app goes to background or inactive
  useEffect(() => {
    const onAppStateChange = (nextState: AppStateStatus) => {
      if (nextState === 'background' || nextState === 'inactive') {
        persistDraftNowRef.current()
      }
    }
    const sub = AppState.addEventListener('change', onAppStateChange)
    return () => {
      sub.remove()
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current)
        autosaveTimerRef.current = null
      }
    }
  }, [])

  // Silently save dirty drafts on hardware back / navigation dismissal
  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', () => {
      persistDraftNowRef.current({ showSavedToast: true })
    })
    return unsubscribe
  }, [navigation])

  // Inline live validation for any malformed chip already in To / Cc / Bcc
  const invalidToCount = useMemo(
    () => toChips.filter((addr) => !isValidSingleEmail(addr)).length,
    [toChips]
  )
  const invalidCcCount = useMemo(
    () => ccChips.filter((addr) => !isValidSingleEmail(addr)).length,
    [ccChips]
  )
  const invalidBccCount = useMemo(
    () => bccChips.filter((addr) => !isValidSingleEmail(addr)).length,
    [bccChips]
  )

  const toErrorText =
    submitError?.field === 'to'
      ? submitError.message
      : invalidToCount > 0
        ? invalidToCount === 1
          ? 'Fix or remove invalid email address before sending.'
          : 'Fix or remove invalid email addresses before sending.'
        : undefined
  const ccErrorText =
    submitError?.field === 'cc'
      ? submitError.message
      : invalidCcCount > 0
        ? invalidCcCount === 1
          ? 'Fix or remove invalid email address before sending.'
          : 'Fix or remove invalid email addresses before sending.'
        : undefined
  const bccErrorText =
    submitError?.field === 'bcc'
      ? submitError.message
      : invalidBccCount > 0
        ? invalidBccCount === 1
          ? 'Fix or remove invalid email address before sending.'
          : 'Fix or remove invalid email addresses before sending.'
        : undefined

  const handleClose = () => {
    persistDraftNow({ showSavedToast: true })
    router.back()
  }

  const handleTone = async (tone: ToneKey) => {
    void Haptics.selectionAsync()
    setActiveTone(tone)
    if (isDemoMode) {
      setBody(TONE_REWRITES[tone])
      markDirty()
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
      markDirty()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), undefined, 2800)
    } finally {
      setRewriting(false)
    }
  }

  const handleSend = () => {
    if (!activeAccount) return

    const validation = validateRecipients({
      to: toChips,
      cc: ccChips,
      bcc: bccChips,
      pendingTo: toInput,
      pendingCc: ccInput,
      pendingBcc: bccInput
    })

    // Commit any pending text into chips so invalid addresses render with danger chips
    if (toInput.trim().length > 0) {
      setToChips(validation.to)
      setToInput('')
    }
    if (ccInput.trim().length > 0) {
      setCcChips(validation.cc)
      setCcInput('')
    }
    if (bccInput.trim().length > 0) {
      setBccChips(validation.bcc)
      setBccInput('')
    }

    if (!validation.valid) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      const targetField = validation.firstInvalidField ?? 'to'
      setSubmitError({
        field: targetField,
        message: validation.errorMessage || 'Fix or remove invalid email address before sending.'
      })
      if (targetField === 'cc' || targetField === 'bcc') {
        setCcBccExpanded(true)
      }
      setTimeout(() => {
        if (targetField === 'cc') ccInputRef.current?.focus()
        else if (targetField === 'bcc') bccInputRef.current?.focus()
        else toInputRef.current?.focus()
      }, 30)
      return
    }

    const draftSnapshot: LocalDraft = {
      id: draftIdRef.current,
      accountId: activeAccount.id,
      threadId: initialSeed.threadId ?? null,
      mode: modeLabel,
      to: validation.to,
      cc: validation.cc,
      bcc: validation.bcc,
      subject,
      body,
      quotedText: initialSeed.quotedText,
      quotedPreview: initialSeed.quotedPreview,
      inReplyTo: initialSeed.inReplyTo,
      updatedAt: Date.now()
    }

    const finalBody = combineBodyAndQuote(body, initialSeed.quotedText)
    const result = sendComposedEmailWithUndo({
      draftId: draftIdRef.current,
      draftSnapshot,
      accountId: activeAccount.id,
      to: validation.to,
      cc: validation.cc,
      bcc: validation.bcc,
      subject: subject.trim() || '(No subject)',
      body: finalBody,
      inReplyTo: initialSeed.inReplyTo || undefined,
      threadId: initialSeed.threadId
    })

    if (!result.ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      setSubmitError({
        field: 'to',
        message: result.error || 'Fix or remove invalid email address before sending.'
      })
      toInputRef.current?.focus()
      return
    }

    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
    sentRef.current = true
    dirtyRef.current = false
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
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
            accessibilityRole="button"
            accessibilityLabel="Close composer"
            style={styles.iconBtn}
          >
            <X size={21} color={theme.textPrimary} strokeWidth={2.2} />
          </Pressable>
          <Text style={[styles.modeTitle, { color: theme.textPrimary }]}>{modeLabel}</Text>
          {saveStatus !== 'idle' && (
            <View style={styles.saveStatusWrap} accessibilityLiveRegion="polite">
              {saveStatus === 'saved' && (
                <Check size={13} color={theme.accentText} strokeWidth={2.4} />
              )}
              <Text style={[styles.savedLabel, { color: theme.textMuted }]}>
                {saveStatus === 'saving'
                  ? 'Saving…'
                  : saveStatus === 'saved'
                    ? 'Saved'
                    : 'Unsaved'}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.headerRight}>
          <Pressable
            onPress={handleSend}
            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
            accessibilityRole="button"
            accessibilityLabel="Send email"
            style={[styles.sendPill, { backgroundColor: theme.accentBtn }]}
          >
            <Text style={[styles.sendText, { color: theme.onPrimary }]}>Send</Text>
            <Send size={15} color={theme.onPrimary} strokeWidth={2.3} />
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
          accessibilityRole="button"
          accessibilityLabel={`Sending from ${activeAccount.name}, ${activeAccount.email}`}
          style={[
            styles.fromBtn,
            { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
          ]}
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

      {/* To Recipient Chip Input */}
      <RecipientChipInput
        label="To"
        recipients={toChips}
        inputValue={toInput}
        onChangeRecipients={(next) => {
          setToChips(next)
          markDirty()
        }}
        onChangeInputValue={(next) => {
          setToInput(next)
          markDirty()
        }}
        theme={theme}
        placeholder="Add recipients…"
        inputRef={toInputRef}
        errorText={toErrorText}
        showCcToggle
        ccExpanded={ccBccExpanded}
        onToggleCc={() => setCcBccExpanded((v) => !v)}
      />

      {/* Expandable Cc & Bcc Rows */}
      {ccBccExpanded && (
        <>
          <RecipientChipInput
            label="Cc"
            recipients={ccChips}
            inputValue={ccInput}
            onChangeRecipients={(next) => {
              setCcChips(next)
              markDirty()
            }}
            onChangeInputValue={(next) => {
              setCcInput(next)
              markDirty()
            }}
            theme={theme}
            placeholder="Add Cc…"
            inputRef={ccInputRef}
            errorText={ccErrorText}
          />
          <RecipientChipInput
            label="Bcc"
            recipients={bccChips}
            inputValue={bccInput}
            onChangeRecipients={(next) => {
              setBccChips(next)
              markDirty()
            }}
            onChangeInputValue={(next) => {
              setBccInput(next)
              markDirty()
            }}
            theme={theme}
            placeholder="Add Bcc…"
            inputRef={bccInputRef}
            errorText={bccErrorText}
          />
        </>
      )}

      {/* Subject Field */}
      <View
        style={[
          styles.subjectRow,
          { backgroundColor: theme.bgElevated, borderBottomColor: theme.borderSubtle }
        ]}
      >
        <Text style={[styles.fieldLabel, { color: theme.textMuted }]}>Subject</Text>
        <TextInput
          value={subject}
          onChangeText={(text) => {
            setSubject(text)
            markDirty()
          }}
          placeholder="Subject"
          placeholderTextColor={theme.textMuted}
          accessibilityLabel="Subject"
          style={[styles.subjectInput, { color: theme.textPrimary }]}
        />
      </View>

      {/* Body Canvas + Collapsible Quoted Message Card */}
      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={styles.bodyScrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          value={body}
          onChangeText={(text) => {
            setBody(text)
            markDirty()
          }}
          placeholder="Write your message…"
          placeholderTextColor={theme.textMuted}
          multiline
          accessibilityLabel="Email body"
          style={[styles.bodyInput, { color: theme.textPrimary }]}
        />

        {initialSeed.quotedText.length > 0 && (
          <View
            style={[
              styles.quoteCard,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setQuotedExpanded((v) => !v)
              }}
              accessibilityRole="button"
              accessibilityLabel={quotedExpanded ? 'Collapse quoted message' : 'Expand quoted message'}
              style={styles.quoteToggle}
            >
              <View style={[styles.quoteAccentBar, { borderLeftColor: theme.borderStrong }]}>
                <Text
                  numberOfLines={1}
                  style={[styles.quotePreviewText, { color: theme.textSecondary }]}
                >
                  {initialSeed.quotedPreview || 'Quoted message'}
                </Text>
              </View>
              {quotedExpanded ? (
                <ChevronUp size={18} color={theme.textSecondary} />
              ) : (
                <ChevronDown size={18} color={theme.textSecondary} />
              )}
            </Pressable>

            {quotedExpanded && (
              <View style={styles.quoteBodyWrap}>
                <View style={[styles.quoteAccentBar, { borderLeftColor: theme.borderStrong }]}>
                  <Text
                    selectable
                    style={[styles.quoteBodyText, { color: theme.textSecondary }]}
                  >
                    {initialSeed.quotedText}
                  </Text>
                </View>
              </View>
            )}
          </View>
        )}
      </ScrollView>

      {/* Bottom Docked AI Assist Quick-Tone Strip (cleanly hidden when AI is Off) */}
      {(isDemoMode || aiConfig.provider !== 'off') && (
        <View
          style={[
            styles.toneBar,
            {
              backgroundColor: theme.bgList,
              borderTopColor: theme.borderSubtle,
              paddingBottom: Math.max(10, insets.bottom)
            }
          ]}
        >
          <Sparkles size={16} color={theme.accentText} />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.toneChipsRow}
          >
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
                  hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled: rewriting }}
                  style={[
                    styles.toneChip,
                    {
                      backgroundColor: active ? theme.accentSoft : theme.bgElevated,
                      borderColor: active ? theme.accent : theme.borderSubtle,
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
                    markDirty()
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
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1, minWidth: 0 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 8 },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  modeTitle: { fontSize: 18, fontWeight: '700', letterSpacing: -0.2 },
  saveStatusWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginLeft: 8
  },
  savedLabel: { fontSize: 12, fontWeight: '500' },
  sendPill: {
    minHeight: 40,
    minWidth: 84,
    paddingHorizontal: 16,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7
  },
  sendText: { fontSize: 14, fontWeight: '700' },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    minHeight: 52,
    gap: 8,
    borderBottomWidth: 1
  },
  fieldLabel: { width: 44, fontSize: 13, fontWeight: '600' },
  fromBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  fromBtnLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 },
  fromName: { fontSize: 13.5, fontWeight: '700' },
  fromEmail: { fontSize: 12.5, flex: 1 },
  linkNotice: {
    fontSize: 12.5,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  subjectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    minHeight: 50,
    gap: 8,
    borderBottomWidth: 1
  },
  subjectInput: { flex: 1, fontSize: 15.5, fontWeight: '600', paddingVertical: 8 },
  bodyScroll: { flex: 1 },
  bodyScrollContent: { padding: 16, flexGrow: 1, gap: 16 },
  bodyInput: {
    minHeight: 140,
    fontSize: 15.5,
    lineHeight: 24,
    textAlignVertical: 'top'
  },
  quoteCard: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: 'hidden'
  },
  quoteToggle: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10
  },
  quoteAccentBar: {
    flex: 1,
    minWidth: 0,
    borderLeftWidth: 2,
    paddingLeft: 10
  },
  quotePreviewText: {
    fontSize: 13,
    lineHeight: 18
  },
  quoteBodyWrap: {
    paddingHorizontal: 14,
    paddingBottom: 14,
    paddingTop: 2
  },
  quoteBodyText: {
    fontSize: 13,
    lineHeight: 19
  },
  toneBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingTop: 10,
    borderTopWidth: 1
  },
  toneChipsRow: { gap: 8, paddingVertical: 2 },
  toneChip: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  toneChipText: { fontSize: 13, fontWeight: '600' },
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
    minHeight: 56,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    marginBottom: 4
  },
  accOptName: { fontSize: 14.5, fontWeight: '700' },
  accOptEmail: { fontSize: 12.5, marginTop: 1 }
})
