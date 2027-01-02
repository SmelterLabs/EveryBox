import { formatMinuteOfDay, regionLocale } from '../../../shared/region'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertCircle,
  Bold,
  BookOpen,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  ImageOff,
  Italic,
  Link2,
  List,
  Maximize2,
  Minimize2,
  Minus,
  PanelRight,
  Paperclip,
  PictureInPicture2,
  RefreshCw,
  Send,
  Smile,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import {
  holdAutosave,
  isAutosaveBeingSent,
  registerComposerDirtyCheck,
  registerComposerFlush,
  useAppStore,
  type QuotedMessageContext
} from '../store/useAppStore'
import { EmailHtmlBody } from './EmailHtmlBody'
import { EmojiPicker } from './EmojiPicker'
import { findEmoticonMatchAtRange, replaceRangeWithText } from '../utils/emoji'
import {
  composeOutgoingEmail,
  escapeHtmlText,
  extractPlainTextFromHtml,
  HELD_IMAGE_SELECTOR,
  holdWebImages,
  isAccountSignatureEnabled,
  isComposerBodyEmpty,
  loadHeldImages,
  plainTextToRichHtml,
  releaseWebImages,
  sanitizeInsertedHtml,
  sanitizeRichHtml,
  splitDraftHtml
} from '../utils/composerHtml'
import { AccountBadge } from './AccountIcon'
import { ConfirmModal, type ConfirmDialogState } from './ConfirmModal'
import { isAIUnconfigured } from '../../../shared/ai-config'
import {
  clearConfirmedAutosaveQuote,
  saveComposerAutosaveOptimized
} from '../utils/composerAutosave'
import { formatQuotedReplyForCompose, formatQuotedReplyText } from '../utils/replyHelper'
import { modKeyPrefix } from '../utils/platform'
import {
  COMPOSER_AVAILABILITY_SHORTCUT,
  COMPOSER_SNIPPET_SHORTCUT,
  formatComboForDisplay,
  getEffectiveShortcut,
  matchesCombo
} from '../utils/shortcuts'
import { ShareAvailabilityPopover } from './composer/ShareAvailabilityPopover'
import { buildHoldTitle, getLocalTimeZone, type AvailabilitySlot } from '../../../../packages/shared/src/availability'
import { displayFileName } from '../utils/displayText'
import type { ComposerAttachment } from '../../../shared/types'

const COMPOSER_POS_KEY = 'everybox:composerPos'
const COMPOSER_SIZE_KEY = 'everybox:composerSize'
const AUTOSAVE_PREFIX = 'everybox:composerDraft:'
const MIN_COMPOSER_WIDTH = 460
const MIN_COMPOSER_HEIGHT = 380

interface ComposerPos {
  x: number
  y: number
}

interface ComposerSize {
  width: number
  height: number
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

interface SavedDraftSnapshot {
  accountId: string
  toChips: string[]
  ccChips: string[]
  bccChips: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  attachments?: ComposerAttachment[]
  quotedMessage?: QuotedMessageContext
  restoredQuotedHtml?: string
  savedAt: number
}

function loadSavedComposerPos(): ComposerPos | null {
  try {
    const raw = localStorage.getItem(COMPOSER_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ComposerPos>
    if (
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y }
    }
  } catch {
    // ignore malformed storage
  }
  return null
}

function clampComposerPos(pos: ComposerPos, width: number, height: number): ComposerPos {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const minVisibleX = Math.min(220, width)
  const x = Math.min(Math.max(12 - (width - minVisibleX), pos.x), Math.max(12, vw - minVisibleX))
  const y = Math.min(Math.max(12, pos.y), Math.max(12, vh - Math.min(84, height)))
  return { x: Math.round(x), y: Math.round(y) }
}

function clampComposerSize(size: ComposerSize): ComposerSize {
  const maxW = Math.max(MIN_COMPOSER_WIDTH, window.innerWidth - 24)
  const maxH = Math.max(MIN_COMPOSER_HEIGHT, window.innerHeight - 24)
  return {
    width: Math.round(Math.min(Math.max(MIN_COMPOSER_WIDTH, size.width), maxW)),
    height: Math.round(Math.min(Math.max(MIN_COMPOSER_HEIGHT, size.height), maxH))
  }
}

function loadSavedComposerSize(): ComposerSize | null {
  try {
    const raw = localStorage.getItem(COMPOSER_SIZE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ComposerSize>
    if (
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height)
    ) {
      return clampComposerSize({ width: parsed.width, height: parsed.height })
    }
  } catch {
    // ignore malformed storage
  }
  return null
}

function parseAddressList(raw: string): string[] {
  return raw
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function mergeRecipients(chips: string[], pendingInput: string): string[] {
  const extra = parseAddressList(pendingInput)
  return Array.from(new Set([...chips, ...extra]))
}

function extractEmail(raw: string): string {
  const m = raw.match(/<([^>]+)>/)
  return (m ? m[1] : raw).trim().toLowerCase()
}

function isValidEmailAddress(raw: string): boolean {
  const email = extractEmail(raw)
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)
}

interface PendingHoldRequest {
  sessionId: number | undefined
  /** Takes the finished batch; true when the message it was made for is still open and now has it. */
  deliver: (batch: { id: string; count: number }) => boolean
}

function randomPendingHoldKey(prefix: 'pending-send' | 'pending-discard'): string {
  const token =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}:${token}`
}

const LOCAL_ONLY_SAVED = 'The mail server could not be reached. This draft is only on this computer.'

async function loadAutosave(key: string, accountId?: string): Promise<SavedDraftSnapshot | null> {
  if (isAutosaveBeingSent(key)) return null
  try {
    const saved = await window.glassmail.getComposerAutosave?.(key, accountId || undefined)
    if (!saved) return null
    let quotedMessage: QuotedMessageContext | undefined
    let restoredQuotedHtml = ''
    if (saved.quotedMessageJson) {
      try {
        const parsed = JSON.parse(saved.quotedMessageJson) as
          | QuotedMessageContext
          | { quotedMessage?: QuotedMessageContext; restoredQuotedHtml?: string }
        if (parsed && typeof parsed === 'object' && ('quotedMessage' in parsed || 'restoredQuotedHtml' in parsed)) {
          quotedMessage = parsed.quotedMessage
          restoredQuotedHtml = typeof parsed.restoredQuotedHtml === 'string' ? parsed.restoredQuotedHtml : ''
        } else {
          quotedMessage = parsed as QuotedMessageContext
        }
      } catch {
        quotedMessage = undefined
      }
    }
    return {
      accountId: saved.accountId || '',
      toChips: Array.isArray(saved.to) ? saved.to : [],
      ccChips: Array.isArray(saved.cc) ? saved.cc : [],
      bccChips: Array.isArray(saved.bcc) ? saved.bcc : [],
      subject: saved.subject || '',
      bodyHtml: saved.bodyHtml || '',
      bodyText: saved.bodyText || '',
      attachments: Array.isArray(saved.attachments) ? saved.attachments : [],
      quotedMessage,
      restoredQuotedHtml,
      savedAt: saved.updatedAt
    }
  } catch {
    return null
  }
}

/** Resolves to the time the text was stored under. */
function persistAutosave(key: string, snap: SavedDraftSnapshot): Promise<number> {
  if (!snap.accountId) return Promise.resolve(Date.now())
  return saveComposerAutosaveOptimized(
    key,
    {
      accountId: snap.accountId,
      toChips: snap.toChips,
      ccChips: snap.ccChips,
      bccChips: snap.bccChips,
      subject: snap.subject,
      bodyHtml: snap.bodyHtml,
      bodyText: snap.bodyText,
      attachments: snap.attachments || [],
      quotedMessage: snap.quotedMessage,
      restoredQuotedHtml: snap.restoredQuotedHtml
    },
    window.glassmail.saveComposerAutosave
  )
    .then((res) => res?.updatedAt ?? Date.now())
    .catch(() => Date.now())
}

function clearAutosave(key: string, accountId?: string): void {
  clearConfirmedAutosaveQuote(key, accountId)
  try {
    localStorage.removeItem(AUTOSAVE_PREFIX + key)
  } catch {
    // ignore
  }
  void window.glassmail.deleteComposerAutosave?.(key, accountId).catch(() => {
    // ignore
  })
}

interface ContactSuggestionItem {
  email: string
  name: string
  sentCount: number
  receivedCount: number
  lastContactedAt: number
}

interface RecipientChipInputProps {
  label: string
  chips: string[]
  input: string
  placeholder?: string
  onChipsChange: (next: string[]) => void
  onInputChange: (next: string) => void
  rightSlot?: React.ReactNode
  externalInputRef?: React.RefObject<HTMLInputElement | null>
}

export const RecipientChipInput: React.FC<RecipientChipInputProps> = ({
  label,
  chips,
  input,
  placeholder,
  onChipsChange,
  onInputChange,
  rightSlot,
  externalInputRef
}) => {
  const internalInputRef = useRef<HTMLInputElement | null>(null)
  const inputRef = externalInputRef || internalInputRef
  const [suggestions, setSuggestions] = useState<ContactSuggestionItem[]>([])
  const [openDropdown, setOpenDropdown] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  // A suggestion replaces a complete address only when the person moved to it
  const [movedToSuggestion, setMovedToSuggestion] = useState(false)

  const commit = (raw: string) => {
    const parsed = parseAddressList(raw)
    if (parsed.length === 0) return
    onChipsChange(Array.from(new Set([...chips, ...parsed])))
    onInputChange('')
    setSuggestions([])
    setOpenDropdown(false)
    setActiveIndex(0)
  }

  const pickSuggestion = (item: ContactSuggestionItem) => {
    const formatted = item.email
    if (!chips.some((c) => c.toLowerCase() === formatted.toLowerCase())) {
      onChipsChange([...chips, formatted])
    }
    onInputChange('')
    setSuggestions([])
    setOpenDropdown(false)
    setActiveIndex(0)
    inputRef.current?.focus()
  }

  const removeSuggestion = async (email: string) => {
    setSuggestions((prev) => {
      const next = prev.filter((item) => item.email.toLowerCase() !== email.toLowerCase())
      if (next.length === 0) {
        setOpenDropdown(false)
        setActiveIndex(0)
      } else {
        setActiveIndex((idx) => Math.min(idx, next.length - 1))
      }
      return next
    })
    try {
      await window.glassmail.deleteContact(email)
    } catch {
      // ignore
    }
    inputRef.current?.focus()
  }

  useEffect(() => {
    const q = input.trim()
    setMovedToSuggestion(false)
    if (!q) {
      setSuggestions([])
      setOpenDropdown(false)
      setActiveIndex(0)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const res = await window.glassmail.searchContacts(q, 8)
        if (cancelled) return
        const existingLower = new Set(chips.map((c) => c.toLowerCase()))
        const filtered = res.filter((c) => !existingLower.has(c.email.toLowerCase()))
        setSuggestions(filtered)
        setOpenDropdown(filtered.length > 0)
        setActiveIndex(0)
      } catch {
        if (!cancelled) {
          setSuggestions([])
          setOpenDropdown(false)
        }
      }
    }, 65)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [input, chips])

  return (
    <div
      className="relative flex min-h-[34px] items-center gap-2.5 py-0.5"
      onClick={() => inputRef.current?.focus()}
    >
      <span className="w-6 shrink-0 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
        {label}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {chips.map((addr) => {
          const valid = isValidEmailAddress(addr)
          return (
            <span
              key={addr}
              className="inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-[3px] text-[12.5px] font-medium"
              style={{
                background: valid ? 'var(--bg-elevated)' : 'rgba(209, 52, 56, 0.10)',
                borderColor: valid ? 'var(--border-subtle)' : 'var(--danger)',
                color: valid ? 'var(--text-primary)' : 'var(--danger)'
              }}
              title={valid ? addr : `Invalid email address: "${addr}" — click × to remove`}
            >
              {!valid && <AlertCircle size={11} className="shrink-0" />}
              <span className="truncate">{addr}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onChipsChange(chips.filter((c) => c !== addr))
                }}
                className="ml-0.5 rounded-full p-0.5 transition hover:bg-[var(--bg-hover)]"
                style={{ color: valid ? 'var(--text-muted)' : 'var(--danger)' }}
                aria-label={`Remove ${addr}`}
              >
                <X size={11} />
              </button>
            </span>
          )
        })}
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => {
            const v = e.target.value
            if (v.includes(',') || v.includes(';')) {
              commit(v)
            } else {
              onInputChange(v)
            }
          }}
          onKeyDown={(e) => {
            if (openDropdown && suggestions.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setMovedToSuggestion(true)
                setActiveIndex((i) => (i + 1) % suggestions.length)
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setMovedToSuggestion(true)
                setActiveIndex((i) => (i - 1 + suggestions.length) % suggestions.length)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setOpenDropdown(false)
                return
              }
              const typedInFull = !movedToSuggestion && isValidEmailAddress(input.trim())
              if ((e.key === 'Enter' || e.key === 'Tab') && !typedInFull) {
                e.preventDefault()
                const chosen = suggestions[activeIndex] || suggestions[0]
                if (chosen) {
                  pickSuggestion(chosen)
                  return
                }
              }
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && input.trim()) {
              e.preventDefault()
              commit(input)
            } else if (e.key === 'Backspace' && !input && chips.length > 0) {
              onChipsChange(chips.slice(0, -1))
            }
          }}
          onBlur={() => {
            setOpenDropdown(false)
            if (input.trim()) commit(input)
          }}
          placeholder={chips.length === 0 ? placeholder : ''}
          aria-label={`${label} recipients`}
          className="quiet-focus min-w-[140px] flex-1 bg-transparent py-0.5 text-[13px] outline-none placeholder:text-[var(--text-muted)]"
        />
      </div>
      {rightSlot && <div className="shrink-0">{rightSlot}</div>}

      {openDropdown && suggestions.length > 0 && (
        <div
          className="absolute left-8 right-0 top-full z-50 mt-0.5 max-h-[240px] overflow-y-auto rounded-xl border py-1 shadow-2xl"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          role="listbox"
          aria-label={`${label} contact suggestions`}
        >
          {suggestions.map((item, idx) => {
            const active = idx === activeIndex
            return (
              <div
                key={item.email}
                role="option"
                aria-selected={active}
                onMouseDown={(e) => {
                  // Prevent input blur before selection commits
                  e.preventDefault()
                  pickSuggestion(item)
                }}
                onMouseEnter={() => setActiveIndex(idx)}
                className="group flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[12.5px] transition"
                style={{
                  background: active ? 'var(--bg-hover)' : 'transparent',
                  color: 'var(--text-primary)'
                }}
              >
                <div className="min-w-0 flex-1">
                  {item.name ? (
                    <div className="truncate font-medium">{item.name}</div>
                  ) : null}
                  <div
                    className="truncate text-[11.5px]"
                    style={{ color: item.name ? 'var(--text-muted)' : 'var(--text-primary)' }}
                  >
                    {item.email}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {item.sentCount > 0 && (
                    <span
                      className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                    >
                      Sent
                    </span>
                  )}
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      void removeSuggestion(item.email)
                    }}
                    className="rounded-md p-1 opacity-60 transition hover:bg-[var(--bg-main)] hover:opacity-100"
                    style={{ color: 'var(--text-muted)' }}
                    title="Remove from suggestions"
                    aria-label={`Remove ${item.email} from suggestions`}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function serializeDraftMetadata(state: {
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  attachments: ComposerAttachment[]
}): string {
  return JSON.stringify({
    accountId: state.accountId,
    to: state.to,
    cc: state.cc,
    bcc: state.bcc,
    subject: state.subject,
    attachments: state.attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      size: a.size,
      localPath: a.localPath,
      remoteAttachmentId: a.remoteAttachmentId
    }))
  })
}

export const Composer: React.FC = () => {
  const open = useAppStore((s) => s.composer.open)
  const [expanded, setExpanded] = useState(false)
  if (!open) return null
  return <ComposerDialog expanded={expanded} setExpanded={setExpanded} />
}

const ComposerDialog: React.FC<{
  expanded: boolean
  setExpanded: React.Dispatch<React.SetStateAction<boolean>>
}> = ({ expanded, setExpanded }) => {
  const {
    composer,
    accounts,
    activeAccountIds,
    snippets,
    settings,
    saveSettings,
    openComposer,
    openSettings,
    settingsOpen,
    confirmDialogOpen,
    readingPane,
    minimizeComposer,
    setComposerPopout,
    restoreComposer,
    closeComposer,
    showToast,
    refreshAll,
    queueSendWithUndo,
    scheduleDeferredHoldRelease
  } = useAppStore(
    useShallow((s) => ({
      composer: s.composer,
      accounts: s.accounts,
      activeAccountIds: s.activeAccountIds,
      snippets: s.snippets,
      settings: s.settings,
      saveSettings: s.saveSettings,
      openComposer: s.openComposer,
      openSettings: s.openSettings,
      settingsOpen: s.settingsOpen,
      confirmDialogOpen: Boolean(s.confirmDialog),
      readingPane: s.readingPane,
      minimizeComposer: s.minimizeComposer,
      setComposerPopout: s.setComposerPopout,
      restoreComposer: s.restoreComposer,
      closeComposer: s.closeComposer,
      showToast: s.showToast,
      refreshAll: s.refreshAll,
      queueSendWithUndo: s.queueSendWithUndo,
      scheduleDeferredHoldRelease: s.scheduleDeferredHoldRelease
    }))
  )

  const aiUnconfigured = isAIUnconfigured(settings?.ai)

  const [accountId, setAccountId] = useState(composer.accountId)
  const [toChips, setToChips] = useState<string[]>([])
  const [toInput, setToInput] = useState('')
  const [ccChips, setCcChips] = useState<string[]>([])
  const [ccInput, setCcInput] = useState('')
  const [bccChips, setBccChips] = useState<string[]>([])
  const [bccInput, setBccInput] = useState('')
  const [showCc, setShowCc] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [subject, setSubject] = useState(composer.subject)
  const [hasBodyText, setHasBodyText] = useState(() => Boolean(composer.body.trim()))
  const [hasEditorInput, setHasEditorInput] = useState(false)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(composer.attachments || [])
  const isMinimized = Boolean(composer.minimized)
  const wasMinimizedRef = useRef(false)
  // Over the reading pane, or in a floating window where there is none or the person asked for it.
  // Both are this one element in two layouts, so the text, caret and typing undo stay as they are.
  const inPane = readingPane && !composer.popout
  const hadReadingPaneRef = useRef(readingPane)
  useLayoutEffect(() => {
    // Gone to the calendar, say: the message waits in the bar instead of springing up over it
    if (hadReadingPaneRef.current && !readingPane && !composer.popout) minimizeComposer()
    hadReadingPaneRef.current = readingPane
  }, [readingPane])

  // Lazy editor body refs so keystrokes never serialize el.innerHTML or run DOMParser twice per key
  const bodyHtmlRef = useRef('')
  const bodyTextRef = useRef(composer.body)
  const editorHtmlStaleRef = useRef(false)
  const bodyTextStaleRef = useRef(false)
  const hasBodyTextRef = useRef(Boolean(composer.body.trim()))
  const hasEditorInputRef = useRef(false)

  // Live autosave status
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'restored'>('idle')
  const saveStatusRef = useRef<'idle' | 'saving' | 'saved' | 'restored'>('idle')
  const updateSaveStatus = useCallback((next: 'idle' | 'saving' | 'saved' | 'restored') => {
    if (saveStatusRef.current === next) return
    saveStatusRef.current = next
    setSaveStatus(next)
  }, [])
  const hydratedRef = useRef(false)
  const initialDraftMetaSigRef = useRef<string | null>(null)
  const initialBodyHtmlRef = useRef<string | null>(null)
  const initialRestoredQuotedHtmlRef = useRef<string | null>(null)
  const autosaveTimerRef = useRef<number | null>(null)
  const skipAutosaveRestoreKeyRef = useRef<string | null>(null)

  // Rich-text editor + To input ref + active formatting indicators + inline link popover
  const editorRef = useRef<HTMLDivElement | null>(null)
  const dragFromEditorRef = useRef(false)
  const isComposingRef = useRef(false)
  const toInputRef = useRef<HTMLInputElement | null>(null)
  const savedRangeRef = useRef<Range | null>(null)
  const caretRef = useRef<Range | null>(null)
  const [fmtActive, setFmtActive] = useState({ bold: false, italic: false, list: false })
  const fmtActiveRef = useRef({ bold: false, italic: false, list: false })
  const [showLinkPopover, setShowLinkPopover] = useState(false)
  const [linkUrl, setLinkUrl] = useState('https://')
  const [linkLabel, setLinkLabel] = useState('')

  // Draggable & resizable window geometry (persisted in localStorage)
  const [position, setPosition] = useState<ComposerPos | null>(() => loadSavedComposerPos())
  const [size, setSize] = useState<ComposerSize | null>(() => loadSavedComposerSize())
  const [isDragging, setIsDragging] = useState(false)
  const [isResizing, setIsResizing] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const didDragRef = useRef(false)

  // Dropdowns / popovers
  const [showAccountMenu, setShowAccountMenu] = useState(false)
  const [showSnippets, setShowSnippets] = useState(false)
  const [showAvailability, setShowAvailability] = useState(false)
  const [createdHoldBatches, setCreatedHoldBatches] = useState<Array<{ id: string; count: number }>>([])
  const [releasingHolds, setReleasingHolds] = useState(false)
  // Hold requests still on their way, and where each batch goes when it arrives: by then its message
  // may have been discarded, put in Drafts or replaced by another one
  const pendingHoldsRef = useRef(new Set<PendingHoldRequest>())
  const pendingHoldsOf = (sessionId: number | undefined) =>
    Array.from(pendingHoldsRef.current).filter((p) => p.sessionId === sessionId)
  const [showSchedule, setShowSchedule] = useState(false)
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)

  // AI Writer bar
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiLoading, setAiLoading] = useState(false)
  const [aiProviderLabel, setAiProviderLabel] = useState<string | null>(null)
  const [sendConfirm, setSendConfirm] = useState<ConfirmDialogState | null>(null)

  // Quoted original message preview (for replies & reopened drafts) and per-message signature toggle
  const [showQuotedPreview, setShowQuotedPreview] = useState(true)
  const [includeQuotedInSend, setIncludeQuotedInSend] = useState(true)
  const [restoredQuotedHtml, setRestoredQuotedHtml] = useState('')
  const [includeSignature, setIncludeSignature] = useState(true)

  const autosaveKey = composer.replyToThreadId
    ? `reply:${composer.replyToThreadId}`
    : composer.draftThreadId || composer.draftRemoteId
      ? `draft:${composer.draftThreadId || composer.draftRemoteId}`
      : 'new'

  // Everything written into the editor goes through here: the page loads whatever images it shows
  const [hasHeldImages, setHasHeldImages] = useState(false)
  const hasHeldImagesRef = useRef(false)
  const scheduleAutosaveRef = useRef<() => void>(() => {})

  const clearPendingAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
  }, [])

  const editorView = (html: string): string =>
    useAppStore.getState().settings?.privacy?.blockRemoteImages === false ? html : holdWebImages(html)
  const showInEditor = useCallback((html: string) => {
    const el = editorRef.current
    if (!el) return
    const view = editorView(html)
    if (el.innerHTML !== view) el.innerHTML = view
    const nextHasHeld =
      view.includes('data-held-src') && Boolean(el.querySelector(HELD_IMAGE_SELECTOR))
    hasHeldImagesRef.current = nextHasHeld
    setHasHeldImages(nextHasHeld)
  }, [])

  const readBodyHtml = useCallback((): string => {
    if (editorHtmlStaleRef.current) {
      const el = editorRef.current
      if (el) {
        const rawHtml = el.innerHTML
        bodyHtmlRef.current = releaseWebImages(rawHtml)
        const nextHasHeld =
          rawHtml.includes('data-held-src') && Boolean(el.querySelector(HELD_IMAGE_SELECTOR))
        hasHeldImagesRef.current = nextHasHeld
        setHasHeldImages(nextHasHeld)
      }
      editorHtmlStaleRef.current = false
      bodyTextStaleRef.current = true
    }
    return bodyHtmlRef.current
  }, [])

  const readBodyText = useCallback((): string => {
    const html = readBodyHtml()
    if (bodyTextStaleRef.current) {
      bodyTextRef.current = extractPlainTextFromHtml(html)
      bodyTextStaleRef.current = false
    }
    return bodyTextRef.current
  }, [readBodyHtml])

  const setEditorHtml = useCallback(
    (html: string) => {
      const clean = sanitizeRichHtml(html)
      const plain = extractPlainTextFromHtml(clean)
      bodyHtmlRef.current = clean
      bodyTextRef.current = plain
      editorHtmlStaleRef.current = false
      bodyTextStaleRef.current = false
      const nextHasText = Boolean(plain.trim())
      hasBodyTextRef.current = nextHasText
      setHasBodyText(nextHasText)
      hasEditorInputRef.current = true
      setHasEditorInput(true)
      showInEditor(clean)
      scheduleAutosaveRef.current()
    },
    [showInEditor]
  )

  // Hydrate composer when opened (restoring unsaved SQLite autosave if present)
  useEffect(() => {
    clearPendingAutosaveTimer()
    hydratedRef.current = false
    initialDraftMetaSigRef.current = null
    initialBodyHtmlRef.current = null
    initialRestoredQuotedHtmlRef.current = null
    let cancelled = false

    const skipAutosaveRestoreKey = skipAutosaveRestoreKeyRef.current
    skipAutosaveRestoreKeyRef.current = null
    const skipAutosaveRestore = skipAutosaveRestoreKey === autosaveKey

    const hasIncomingPayload = Boolean(
      composer.body.trim() ||
        composer.bodyHtml?.trim() ||
        composer.draftThreadId ||
        composer.draftRemoteId ||
        composer.attachments?.some((a) => !a.forwardOf)
    )

    const initAccountId = composer.accountId || accounts[0]?.id || ''
    const initTo = parseAddressList(composer.to)
    const initCc = parseAddressList(composer.cc)
    const initBcc = parseAddressList(composer.bcc)
    const initSubject = composer.subject
    let initHtml = ''
    let initRestoredQuote = ''
    if (composer.bodyHtml) {
      const split = splitDraftHtml(composer.bodyHtml)
      initHtml = split.bodyHtml
      initRestoredQuote = composer.quotedMessage ? '' : split.quotedHtml || composer.restoredQuotedHtml || ''
    } else {
      initHtml = plainTextToRichHtml(composer.body, { webImages: false })
      initRestoredQuote = composer.quotedMessage ? '' : composer.restoredQuotedHtml || ''
    }
    const initAttachments = composer.attachments || []

    const applyHydration = (saved: SavedDraftSnapshot | null) => {
      if (cancelled) return
      const shouldRestoreAutosave = Boolean(
        saved &&
          !hasIncomingPayload &&
          (saved.bodyText.trim() ||
            saved.subject.trim() ||
            (saved.attachments && saved.attachments.length > 0) ||
            (composer.mode === 'new' && saved.toChips.length > 0))
      )

      let finalAccountId = initAccountId
      let finalTo = initTo
      let finalCc = initCc
      let finalBcc = initBcc
      let finalSubject = initSubject
      let finalHtml = initHtml
      let finalRestoredQuote = initRestoredQuote
      let finalAttachments = initAttachments

      if (shouldRestoreAutosave && saved) {
        if (saved.accountId && accounts.some((a) => a.id === saved.accountId)) {
          finalAccountId = saved.accountId
        }
        if (saved.toChips.length > 0 && finalTo.length === 0) finalTo = saved.toChips
        if (saved.ccChips.length > 0 && finalCc.length === 0) finalCc = saved.ccChips
        if (saved.bccChips.length > 0 && finalBcc.length === 0) finalBcc = saved.bccChips
        if (saved.subject && !finalSubject) finalSubject = saved.subject
        finalHtml = saved.bodyHtml ? splitDraftHtml(saved.bodyHtml).bodyHtml : plainTextToRichHtml(saved.bodyText, { webImages: false })
        finalRestoredQuote = composer.quotedMessage ? '' : saved.restoredQuotedHtml || finalRestoredQuote
        // Replies and forwards of a conversation share one autosave: the original's files belong to the
        // forward being opened, never to a reply
        finalAttachments = [...initAttachments, ...(saved.attachments || []).filter((a) => !a.forwardOf)]
        updateSaveStatus('restored')
      } else {
        updateSaveStatus('idle')
      }

      const finalAccount = accounts.find((a) => a.id === finalAccountId) || accounts[0]
      const finalPlainText = extractPlainTextFromHtml(finalHtml)
      bodyHtmlRef.current = finalHtml
      bodyTextRef.current = finalPlainText
      editorHtmlStaleRef.current = false
      bodyTextStaleRef.current = false
      const nextHasText = Boolean(finalPlainText.trim())
      hasBodyTextRef.current = nextHasText
      hasEditorInputRef.current = false
      if (composer.draftThreadId || composer.draftRemoteId) {
        initialDraftMetaSigRef.current = serializeDraftMetadata({
          accountId: finalAccountId,
          to: finalTo,
          cc: finalCc,
          bcc: finalBcc,
          subject: finalSubject,
          attachments: finalAttachments
        })
        initialBodyHtmlRef.current = finalHtml
        initialRestoredQuotedHtmlRef.current = finalRestoredQuote
      } else {
        initialDraftMetaSigRef.current = null
        initialBodyHtmlRef.current = null
        initialRestoredQuotedHtmlRef.current = null
      }
      setAccountId(finalAccountId)
      setToChips(finalTo)
      setToInput('')
      setCcChips(finalCc)
      setCcInput('')
      setBccChips(finalBcc)
      setBccInput('')
      setShowCc(finalCc.length > 0)
      setShowBcc(finalBcc.length > 0)
      setSubject(finalSubject)
      setHasBodyText(nextHasText)
      setHasEditorInput(false)
      setRestoredQuotedHtml(finalRestoredQuote)
      setIncludeSignature(isAccountSignatureEnabled(finalAccount, settings))
      setAttachments(finalAttachments)
      setAiPrompt('')
      setAiProviderLabel(null)
      setSendConfirm(null)
      setShowAccountMenu(false)
      setShowSnippets(false)
      setShowAvailability(false)
      const seedRestored = Array.isArray(composer.restoredHoldBatches) ? composer.restoredHoldBatches : []
      setCreatedHoldBatches(seedRestored)
      if (seedRestored.length > 0 && finalAccountId) {
        void window.glassmail
          .rebindDraftSchedulingHolds?.(
            seedRestored.map((item) => item.id),
            finalAccountId,
            autosaveKey,
            finalSubject,
            [...finalTo, ...finalCc]
          )
          .catch(() => undefined)
      }
      // For unsaved new messages ('new'), only adopt DB holds when restoring the matching 'new'
      // autosave (e.g. after a crash/restart). Saved drafts and replies always load their scoped
      // holds unless that key is currently mid-send.
      const shouldLoadStoredHolds =
        !isAutosaveBeingSent(autosaveKey) && (autosaveKey !== 'new' || shouldRestoreAutosave)
      if (shouldLoadStoredHolds) {
        void window.glassmail
          .listDraftSchedulingHolds?.(autosaveKey, finalAccountId)
          .then((batches) => {
            if (cancelled || !Array.isArray(batches) || batches.length === 0) return
            const restored = batches
              .map((b) => ({
                id: b.id,
                count: b.slots.filter((s) => s.status === 'held').length
              }))
              .filter((b) => b.count > 0)
            if (restored.length > 0) {
              setCreatedHoldBatches((prev) => {
                const byId = new Map(prev.map((item) => [item.id, item]))
                for (const item of restored) byId.set(item.id, item)
                return Array.from(byId.values())
              })
            }
          })
          .catch(() => undefined)
      }
      setShowSchedule(false)
      setShowLinkPopover(false)
      setShowEmojiPicker(false)
      setShowQuotedPreview(true)
      setIncludeQuotedInSend(true)

      requestAnimationFrame(() => {
        if (cancelled) return
        showInEditor(finalHtml)
        hydratedRef.current = true
        const addressedDraft = Boolean(composer.draftThreadId || composer.draftRemoteId) && finalTo.length > 0
        if (!addressedDraft && (composer.mode === 'forward' || composer.mode === 'new' || finalTo.length === 0)) {
          toInputRef.current?.focus()
        } else {
          editorRef.current?.focus()
        }
      })
    }

    if (skipAutosaveRestore || hasIncomingPayload) {
      applyHydration(null)
    } else {
      applyHydration(null)
      void loadAutosave(autosaveKey).then((saved) => {
        if (saved && !cancelled) {
          applyHydration(saved)
        }
      })
    }

    return () => {
      cancelled = true
      clearPendingAutosaveTimer()
    }
  }, [
    composer.sessionId,
    composer.mode,
    composer.to,
    composer.cc,
    composer.bcc,
    composer.subject,
    composer.body,
    composer.bodyHtml,
    composer.accountId,
    composer.quotedMessage,
    composer.restoredQuotedHtml,
    autosaveKey,
    clearPendingAutosaveTimer,
    showInEditor
  ])

  // Fetch the original's files as soon as a forward opens, while the original is where it was
  useEffect(() => {
    const files = (composer.attachments || []).flatMap((a) => (a.forwardOf && !a.localPath ? [a.forwardOf] : []))
    if (files.length === 0 || accounts.find((a) => a.id === composer.accountId)?.isDemo) return
    void window.glassmail.prepareForwardedFiles(files).then((res) => {
      if (!res.ok) showToast(`The original's files could not be fetched yet: ${res.error}`, undefined, 6000)
    })
  }, [composer.sessionId])

  const hasQuoted = Boolean(composer.quotedMessage || restoredQuotedHtml)
  // The files a forward opens with are not the person's work; adding or removing one is
  const attachmentsChanged =
    attachments.some((a) => !a.forwardOf) || attachments.length < (composer.attachments || []).length
  const isExistingDraft = Boolean(composer.draftThreadId || composer.draftRemoteId)
  const currentDraftMetaSig = useMemo(
    () =>
      isExistingDraft
        ? serializeDraftMetadata({
            accountId,
            to: mergeRecipients(toChips, toInput),
            cc: mergeRecipients(ccChips, ccInput),
            bcc: mergeRecipients(bccChips, bccInput),
            subject,
            attachments
          })
        : null,
    [isExistingDraft, accountId, toChips, toInput, ccChips, ccInput, bccChips, bccInput, subject, attachments]
  )
  const isNonBodyDirty = isExistingDraft
    ? initialDraftMetaSigRef.current !== null &&
      (currentDraftMetaSig !== initialDraftMetaSigRef.current ||
        restoredQuotedHtml !== initialRestoredQuotedHtmlRef.current)
    : Boolean(
        attachmentsChanged ||
          (composer.mode === 'new' && (subject.trim() || toChips.length > 0 || toInput.trim()))
      )
  const isLikelyDirty = isExistingDraft
    ? initialDraftMetaSigRef.current !== null && (isNonBodyDirty || hasEditorInput)
    : Boolean(hasBodyText || isNonBodyDirty)

  const computeIsDirty = (): boolean => {
    if (isExistingDraft) {
      if (initialDraftMetaSigRef.current === null) return false
      if (isNonBodyDirty) return true
      return readBodyHtml() !== initialBodyHtmlRef.current
    }
    const hasTextNow = editorHtmlStaleRef.current
      ? Boolean((editorRef.current?.textContent || '').replace(/\u00a0/g, ' ').trim())
      : Boolean(bodyTextRef.current.trim())
    return Boolean(hasTextNow || isNonBodyDirty)
  }

  const computeIsDirtyRef = useRef<() => boolean>(() => false)
  computeIsDirtyRef.current = computeIsDirty

  const fallbackAccountId = accounts[0]?.id || ''
  const latestDraftFieldsRef = useRef({
    autosaveKey,
    accountId,
    fallbackAccountId,
    toChips,
    toInput,
    ccChips,
    ccInput,
    bccChips,
    bccInput,
    subject,
    attachments,
    quotedMessage: composer.quotedMessage,
    restoredQuotedHtml
  })
  latestDraftFieldsRef.current = {
    autosaveKey,
    accountId,
    fallbackAccountId,
    toChips,
    toInput,
    ccChips,
    ccInput,
    bccChips,
    bccInput,
    subject,
    attachments,
    quotedMessage: composer.quotedMessage,
    restoredQuotedHtml
  }

  const writeAutosaveNow = () => {
    clearPendingAutosaveTimer()
    const latest = latestDraftFieldsRef.current
    void persistAutosave(latest.autosaveKey, {
      accountId: latest.accountId || latest.fallbackAccountId,
      toChips: mergeRecipients(latest.toChips, latest.toInput),
      ccChips: mergeRecipients(latest.ccChips, latest.ccInput),
      bccChips: mergeRecipients(latest.bccChips, latest.bccInput),
      subject: latest.subject,
      bodyHtml: readBodyHtml(),
      bodyText: readBodyText(),
      attachments: latest.attachments,
      quotedMessage: latest.quotedMessage,
      restoredQuotedHtml: latest.restoredQuotedHtml,
      savedAt: Date.now()
    })
    updateSaveStatus('saved')
  }

  // Continuous debounced autosave (never loses typed text until explicitly deleted or sent)
  const scheduleAutosave = () => {
    if (!hydratedRef.current) return
    clearPendingAutosaveTimer()
    const likelyDirtyNow = isExistingDraft
      ? initialDraftMetaSigRef.current !== null && (isNonBodyDirty || hasEditorInputRef.current)
      : Boolean(hasBodyTextRef.current || isNonBodyDirty)
    if (!likelyDirtyNow) {
      if (saveStatusRef.current === 'saving') updateSaveStatus('idle')
      return
    }

    updateSaveStatus('saving')
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null
      if (!computeIsDirtyRef.current()) {
        if (hasEditorInputRef.current) {
          hasEditorInputRef.current = false
          setHasEditorInput(false)
        }
        if (saveStatusRef.current === 'saving') updateSaveStatus('idle')
        return
      }
      writeAutosaveNow()
    }, 650)
  }
  scheduleAutosaveRef.current = scheduleAutosave

  useEffect(() => {
    if (!hydratedRef.current) return
    scheduleAutosaveRef.current()
  }, [
    autosaveKey,
    accountId,
    fallbackAccountId,
    toChips,
    toInput,
    ccChips,
    ccInput,
    bccChips,
    bccInput,
    subject,
    attachments,
    composer.quotedMessage,
    restoredQuotedHtml
  ])

  useEffect(() => clearPendingAutosaveTimer, [clearPendingAutosaveTimer])

  // Track active rich-text formatting states under the caret
  const refreshFormatState = useCallback(() => {
    try {
      const bold = document.queryCommandState('bold')
      const italic = document.queryCommandState('italic')
      const list = document.queryCommandState('insertUnorderedList')
      const prev = fmtActiveRef.current
      if (prev.bold === bold && prev.italic === italic && prev.list === list) return
      const next = { bold, italic, list }
      fmtActiveRef.current = next
      setFmtActive(next)
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const onSelChange = () => {
      const sel = window.getSelection()
      if (sel && editorRef.current && sel.anchorNode && editorRef.current.contains(sel.anchorNode)) {
        if (sel.rangeCount > 0) caretRef.current = sel.getRangeAt(0).cloneRange()
        refreshFormatState()
      }
    }
    document.addEventListener('selectionchange', onSelChange)
    return () => document.removeEventListener('selectionchange', onSelChange)
  }, [refreshFormatState])

  // Keep saved composer position clamped inside the viewport on open and window resize
  useEffect(() => {
    if (isMinimized || inPane || !position || expanded) return
    const clampCurrent = () => {
      const rect = dialogRef.current?.getBoundingClientRect()
      const w = rect?.width || 860
      const h = rect?.height || 680
      setPosition((prev) => {
        if (!prev) return prev
        const clamped = clampComposerPos(prev, w, h)
        return clamped.x === prev.x && clamped.y === prev.y ? prev : clamped
      })
    }
    requestAnimationFrame(clampCurrent)
    window.addEventListener('resize', clampCurrent)
    return () => window.removeEventListener('resize', clampCurrent)
  }, [isMinimized, inPane, expanded])

  /** Focuses the message with the caret where it was, or at the end */
  const placeCaret = (range: Range | null) => {
    const el = editorRef.current
    const sel = window.getSelection()
    if (!el || !sel) return
    el.focus()
    let target = range
    if (!target || !el.contains(target.startContainer) || !el.contains(target.endContainer)) {
      target = document.createRange()
      target.selectNodeContents(el)
      target.collapse(false)
    }
    sel.removeAllRanges()
    sel.addRange(target)
  }

  // Restore focus when returning from minimized state
  useEffect(() => {
    const wasMinimized = wasMinimizedRef.current
    wasMinimizedRef.current = isMinimized
    if (wasMinimized && !isMinimized) {
      requestAnimationFrame(() => {
        if (toChips.length === 0 && !toInput.trim() && (composer.mode === 'new' || composer.mode === 'forward')) {
          toInputRef.current?.focus()
        } else {
          placeCaret(caretRef.current)
        }
      })
    }
  }, [isMinimized, composer.mode, toChips.length, toInput])

  const activeAccount = accounts.find((a) => a.id === accountId) || accounts[0]
  const accountSignatureEnabled = isAccountSignatureEnabled(activeAccount, settings)
  const sanitizedSignaturePreview = useMemo(
    () =>
      accountSignatureEnabled && activeAccount?.signatureHtml?.trim()
        ? sanitizeRichHtml(activeAccount.signatureHtml)
        : '',
    [accountSignatureEnabled, activeAccount?.signatureHtml]
  )
  const quotedPreviewMessage = useMemo(
    () =>
      composer.quotedMessage
        ? { from: { name: composer.quotedMessage.fromName, email: composer.quotedMessage.fromEmail } }
        : undefined,
    [composer.quotedMessage]
  )

  const buildComposed = () => {
    const currentHtml = readBodyHtml()
    const currentText = readBodyText()
    const quotedHtml = includeQuotedInSend
      ? composer.quotedMessage
        ? formatQuotedReplyForCompose(composer.quotedMessage)
        : restoredQuotedHtml
      : ''
    const quotedText = includeQuotedInSend
      ? composer.quotedMessage
        ? formatQuotedReplyText(composer.quotedMessage)
        : restoredQuotedHtml
          ? `\n\n${extractPlainTextFromHtml(restoredQuotedHtml)}`
          : ''
      : ''
    return composeOutgoingEmail({
      bodyHtml: currentHtml,
      bodyText: currentText,
      signatureHtml: activeAccount?.signatureHtml,
      signatureEnabled: includeSignature && accountSignatureEnabled,
      quotedHtml,
      quotedText,
      includeQuoted: includeQuotedInSend
    })
  }

  const makeDraftRestore = () => {
    const currentHtml = readBodyHtml()
    const currentText = readBodyText()
    return {
      mode: composer.mode,
      accountId: activeAccount?.id || accountId,
      to: mergeRecipients(toChips, toInput).join(', '),
      cc: mergeRecipients(ccChips, ccInput).join(', '),
      bcc: mergeRecipients(bccChips, bccInput).join(', '),
      subject,
      body: currentText,
      bodyHtml: currentHtml,
      replyToThreadId: composer.replyToThreadId,
      replyToMessageId: composer.replyToMessageId,
      draftThreadId: composer.draftThreadId,
      draftRemoteId: composer.draftRemoteId,
      attachments,
      quotedMessage: composer.quotedMessage,
      restoredQuotedHtml: composer.quotedMessage ? undefined : restoredQuotedHtml || undefined,
      ...(createdHoldBatches.length > 0 ? { restoredHoldBatches: [...createdHoldBatches] } : {}),
      popout: composer.popout
    }
  }

  // Puts the letter in Drafts while the window may already show another one
  const saveToDrafts = (persisted: Promise<number>) => {
    const key = autosaveKey
    const restoreState = makeDraftRestore()
    const composed = buildComposed()
    const release = holdAutosave(key)
    const holdBatchIds = createdHoldBatches.map((b) => b.id)
    const saving = window.glassmail
      .saveDraft({
        accountId: activeAccount?.id || accountId,
        to: mergeRecipients(toChips, toInput),
        cc: mergeRecipients(ccChips, ccInput),
        bcc: mergeRecipients(bccChips, bccInput),
        subject: subject || '(No subject)',
        bodyHtml: composed.bodyHtml,
        bodyText: composed.bodyText,
        replyToMessageId: composer.replyToMessageId,
        threadId: composer.replyToThreadId,
        draftThreadId: composer.draftThreadId,
        draftRemoteId: composer.draftRemoteId,
        attachments,
        ...(holdBatchIds.length > 0 ? { schedulingHoldBatchIds: holdBatchIds } : {})
      })
      .catch((err: unknown) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        draftThreadId: undefined,
        draftRemoteId: undefined,
        localOnly: undefined,
        missingFiles: undefined
      }))
    // Holds that arrive after the window closed belong to the saved draft
    for (const pending of pendingHoldsOf(composer.sessionId)) {
      pending.deliver = (batch) => {
        void saving.then(async (res) => {
          const draftKey = composer.replyToThreadId
            ? `reply:${composer.replyToThreadId}`
            : res.draftThreadId && `draft:${res.draftThreadId}`
          if (res.ok && draftKey) {
            await window.glassmail.rebindDraftSchedulingHolds?.([batch.id], activeAccount?.id || accountId, draftKey)
          } else {
            await window.glassmail.releaseSchedulingHolds(batch.id)
          }
        }).catch(() => undefined)
        return false
      }
    }
    void saving
      .then(async (res) => {
        if (!res.ok) {
          const message = `The draft was not saved. ${res.error || ''}`.trim()
          if (useAppStore.getState().composer.open) {
            showToast(message, async () => openComposer(restoreState), 600_000, { actionLabel: 'Open message', selfToast: true })
          } else {
            openComposer(restoreState)
            showToast(message, undefined, 20_000)
          }
          return
        }
        // The letter is in Drafts now; left here, the next new message would open with it.
        // A message begun since then shares the autosave, and its text stays.
        const storedAt = await persisted
        const stored = await window.glassmail.getComposerAutosave?.(key).catch(() => null)
        if (!stored || stored.updatedAt <= storedAt) clearAutosave(key)
        void refreshAll()
        if (res.missingFiles?.length) {
          showToast(`Draft saved without ${res.missingFiles.join(', ')}, which is no longer where it was.`, undefined, 20_000)
        } else if (res.localOnly) {
          showToast(LOCAL_ONLY_SAVED, undefined, 8000)
        }
      })
      .finally(release)
    // Opened again, it must be the same draft, not a second one
    return async () => {
      const res = await saving
      openComposer({
        ...restoreState,
        // A saved reply lies in the conversation it answers, which is not the draft's to discard
        draftThreadId: composer.replyToThreadId ? undefined : res.draftThreadId ?? restoreState.draftThreadId,
        draftRemoteId: res.draftRemoteId ?? restoreState.draftRemoteId
      })
    }
  }

  // Flush current dirty draft to Drafts folder when switching away from a minimized draft
  const flushDraftRef = useRef<() => { saved: boolean }>(() => ({ saved: false }))
  flushDraftRef.current = () => {
    skipAutosaveRestoreKeyRef.current = autosaveKey
    clearPendingAutosaveTimer()
    if (!computeIsDirty()) return { saved: false }
    saveToDrafts(Promise.resolve(Date.now()))
    return { saved: true }
  }

  useEffect(() => {
    registerComposerFlush(() => flushDraftRef.current())
    registerComposerDirtyCheck(() => computeIsDirtyRef.current())
    return () => {
      registerComposerFlush(null)
      registerComposerDirtyCheck(null)
    }
  }, [])

  const handleMinimize = () => {
    setShowAccountMenu(false)
    setShowSnippets(false)
    setShowAvailability(false)
    setShowSchedule(false)
    setShowLinkPopover(false)
    setShowEmojiPicker(false)
    minimizeComposer()
  }

  const handleRestore = () => {
    restoreComposer()
  }

  // Backdrop, X, Esc and Save draft: closes at once and keeps the text in Drafts
  const closeIntoDrafts = (evenUnchanged: boolean) => {
    clearPendingAutosaveTimer()
    if (!evenUnchanged && !computeIsDirty()) {
      const orphanHoldBatches = [...createdHoldBatches]
      if (orphanHoldBatches.length > 0) {
        setCreatedHoldBatches([])
        void Promise.allSettled(orphanHoldBatches.map((b) => window.glassmail.releaseSchedulingHolds(b.id)))
        showToast('Released tentative holds from empty draft', undefined, 3000)
      }
      closeComposer()
      return
    }
    const persisted = persistAutosave(autosaveKey, {
      accountId: activeAccount?.id || accountId,
      toChips: mergeRecipients(toChips, toInput),
      ccChips: mergeRecipients(ccChips, ccInput),
      bccChips: mergeRecipients(bccChips, bccInput),
      subject,
      bodyHtml: readBodyHtml(),
      bodyText: readBodyText(),
      attachments,
      quotedMessage: composer.quotedMessage,
      restoredQuotedHtml,
      savedAt: Date.now()
    })
    const reopen = saveToDrafts(persisted)
    closeComposer()
    showToast('Draft saved', reopen, 4500)
  }
  const handleSafeClose = () => closeIntoDrafts(false)

  // Explicit Discard: clears local autosave, removes saved draft thread if present, and defers hold release until the Undo window closes
  const handleDiscardDraft = () => {
    clearPendingAutosaveTimer()
    const batchesToRelease = [...createdHoldBatches]
    const restoreState = {
      ...makeDraftRestore(),
      draftThreadId: undefined,
      draftRemoteId: undefined,
      ...(batchesToRelease.length > 0 ? { restoredHoldBatches: batchesToRelease } : {})
    }
    const restoreAutosaveKey = restoreState.replyToThreadId ? `reply:${restoreState.replyToThreadId}` : 'new'
    const restoreSnapshot: SavedDraftSnapshot = {
      accountId: restoreState.accountId || activeAccount?.id || accountId,
      toChips: mergeRecipients(toChips, toInput),
      ccChips: mergeRecipients(ccChips, ccInput),
      bccChips: mergeRecipients(bccChips, bccInput),
      subject,
      bodyHtml: restoreState.bodyHtml || '',
      bodyText: restoreState.body || '',
      attachments,
      quotedMessage: composer.quotedMessage,
      restoredQuotedHtml,
      savedAt: Date.now()
    }
    const { draftRemoteId, draftThreadId } = composer
    const existingDraftThreadId = composer.replyToThreadId ? undefined : draftThreadId
    const hadContent = computeIsDirty() || Boolean(draftThreadId || draftRemoteId) || batchesToRelease.length > 0
    const pendingHolds = pendingHoldsOf(composer.sessionId)
    for (const pending of pendingHolds) {
      pending.deliver = (batch) => {
        void window.glassmail.releaseSchedulingHolds(batch.id).catch(() => undefined)
        return false
      }
    }
    clearAutosave(autosaveKey)
    setCreatedHoldBatches([])
    closeComposer()
    let cancelPendingHoldRelease: (() => void) | null = null
    if (batchesToRelease.length > 0) {
      if (hadContent) {
        const targetAcc = restoreSnapshot.accountId
        if (targetAcc) {
          void window.glassmail
            .rebindDraftSchedulingHolds?.(
              batchesToRelease.map((b) => b.id),
              targetAcc,
              randomPendingHoldKey('pending-discard'),
              subject || '',
              [...restoreSnapshot.toChips, ...restoreSnapshot.ccChips]
            )
            .catch(() => undefined)
        }
        cancelPendingHoldRelease = scheduleDeferredHoldRelease(
          batchesToRelease.map((b) => b.id),
          6500
        )
      } else {
        void Promise.allSettled(batchesToRelease.map((b) => window.glassmail.releaseSchedulingHolds(b.id)))
      }
    }
    const preserveOpts = batchesToRelease.length > 0 && hadContent ? { preserveSchedulingHolds: true } : undefined
    let discardPromise: Promise<unknown> | null = null
    if (existingDraftThreadId) {
      discardPromise = (
        preserveOpts
          ? window.glassmail.deleteThreadsPermanently([existingDraftThreadId], preserveOpts)
          : window.glassmail.deleteThreadsPermanently([existingDraftThreadId])
      ).then(() => refreshAll())
    } else if (draftRemoteId) {
      const targetAccountId = composer.accountId || accountId
      discardPromise = (
        preserveOpts
          ? window.glassmail.discardDraft(targetAccountId, draftRemoteId, preserveOpts)
          : window.glassmail.discardDraft(targetAccountId, draftRemoteId)
      ).then((res) => {
        if (!res.ok) showToast(res.error || 'The draft could not be removed.', undefined, 10_000)
        void refreshAll()
      })
    }
    if (hadContent) {
      showToast(
        batchesToRelease.length > 0 ? 'Draft discarded (holds release in 6s)' : 'Draft discarded',
        async () => {
          cancelPendingHoldRelease?.()
          cancelPendingHoldRelease = null
          // Wait for any in-flight discard IPC to finish clearing old rows, then immediately persist
          // the restored autosave so draft_authorized_attachments re-authorizes any local or
          // forwarded-files paths even if the user sends without making further edits.
          await discardPromise?.catch(() => undefined)
          await persistAutosave(restoreAutosaveKey, { ...restoreSnapshot, savedAt: Date.now() })
          openComposer(restoreState)
          if (pendingHolds.length > 0) {
            showToast('Draft restored. The times you added last are not held on your calendar.', undefined, 5000)
          }
        },
        6000,
        { selfToast: pendingHolds.length > 0 }
      )
    }
  }

  const validateRecipientsBeforeSend = (toList: string[], ccList: string[], bccList: string[]): boolean => {
    if (toList.length === 0) {
      showToast('Please enter at least one recipient.')
      return false
    }
    const invalid = [...toList, ...ccList, ...bccList].filter((addr) => !isValidEmailAddress(addr))
    if (invalid.length > 0) {
      showToast(`Invalid email address: ${invalid[0]}`, undefined, 4500)
      return false
    }
    return true
  }

  const executeScheduledSend = async (scheduleAt: number) => {
    const recipients = mergeRecipients(toChips, toInput)
    const ccList = mergeRecipients(ccChips, ccInput)
    const bccList = mergeRecipients(bccChips, bccInput)
    if (!validateRecipientsBeforeSend(recipients, ccList, bccList)) return

    clearPendingAutosaveTimer()
    const composed = buildComposed()
    const holdBatchIds = createdHoldBatches.map((b) => b.id)
    const res = await window.glassmail.sendEmail({
      accountId: activeAccount?.id || accountId,
      to: recipients,
      cc: ccList,
      bcc: bccList,
      subject: subject || '(No subject)',
      bodyHtml: composed.bodyHtml,
      bodyText: composed.bodyText,
      replyToMessageId: composer.replyToMessageId,
      threadId: composer.replyToThreadId,
      draftThreadId: composer.draftThreadId,
      draftRemoteId: composer.draftRemoteId,
      attachments,
      ...(holdBatchIds.length > 0 ? { schedulingHoldBatchIds: holdBatchIds } : {}),
      scheduleAt
    })
    if (res.ok) {
      clearAutosave(autosaveKey)
      closeComposer()
      await refreshAll()
      showToast(`Scheduled for ${new Date(scheduleAt).toLocaleString(regionLocale())}`)
    } else {
      showToast(res.error || 'Failed to schedule message')
    }
  }

  const moveAiTextIntoMessage = () => {
    const moved = aiPrompt.trim()
    if (!moved) return
    setEditorHtml(plainTextToRichHtml(moved, { webImages: false }))
    setAiPrompt('')
    requestAnimationFrame(() => placeCaret(null))
  }

  const dispatchImmediateSend = (recipients: string[], ccList: string[], bccList: string[]) => {
    clearPendingAutosaveTimer()
    const composed = buildComposed()
    const holdBatchIds = createdHoldBatches.map((b) => b.id)
    const targetAccountId = activeAccount?.id || accountId
    const payload = {
      accountId: targetAccountId,
      to: recipients,
      cc: ccList,
      bcc: bccList,
      subject: subject || '(No subject)',
      bodyHtml: composed.bodyHtml,
      bodyText: composed.bodyText,
      replyToMessageId: composer.replyToMessageId,
      threadId: composer.replyToThreadId,
      draftThreadId: composer.draftThreadId,
      draftRemoteId: composer.draftRemoteId,
      attachments,
      ...(holdBatchIds.length > 0 ? { schedulingHoldBatchIds: holdBatchIds } : {})
    }
    const draftRestore = makeDraftRestore()
    const secs = settings?.undoSendSeconds ?? 5
    // Rebind active draft holds to a unique pending-send key immediately so another composer
    // opened during the undo-send delay (or after restart) never adopts or releases them.
    if (holdBatchIds.length > 0 && targetAccountId) {
      void window.glassmail
        .rebindDraftSchedulingHolds?.(
          holdBatchIds,
          targetAccountId,
          randomPendingHoldKey('pending-send'),
          payload.subject,
          [...recipients, ...ccList]
        )
        .catch(() => undefined)
    }
    closeComposer()
    queueSendWithUndo(payload, draftRestore, secs, autosaveKey)
  }

  const initiateSend = (scheduleAt?: number) => {
    if (scheduleAt) {
      setShowSchedule(false)
    }
    // Sent now, the message would go out without the holds made for it
    if (pendingHoldsOf(composer.sessionId).length > 0) {
      showToast('Still holding your times on the calendar. Try again in a moment.', undefined, 2600)
      return
    }
    const recipients = mergeRecipients(toChips, toInput)
    const ccList = mergeRecipients(ccChips, ccInput)
    const bccList = mergeRecipients(bccChips, bccInput)
    if (!validateRecipientsBeforeSend(recipients, ccList, bccList)) return

    const proceed = () => {
      if (scheduleAt) {
        void executeScheduledSend(scheduleAt)
      } else {
        dispatchImmediateSend(recipients, ccList, bccList)
      }
    }

    const bodyEmpty = isComposerBodyEmpty(readBodyHtml(), readBodyText())
    const pendingAiText = !aiUnconfigured ? aiPrompt.trim() : ''

    if (pendingAiText && bodyEmpty) {
      const preview = pendingAiText.length > 180 ? `${pendingAiText.slice(0, 179)}…` : pendingAiText
      setSendConfirm({
        title: 'Your message is empty. Did you mean to write this in the message?',
        description: `This text is in the AI drafting box, so it will not be sent:\n\n"${preview}"`,
        confirmLabel: 'Move it into the message',
        secondaryConfirmLabel: 'Send without text',
        cancelLabel: 'Cancel',
        onConfirm: () => {
          moveAiTextIntoMessage()
        },
        onSecondaryConfirm: proceed
      })
      return
    }

    const isForward = composer.mode === 'forward'
    const hasAttachments = attachments.length > 0
    if (bodyEmpty && !isForward && !hasAttachments) {
      setSendConfirm({
        title: 'Send this message without any text?',
        description: scheduleAt
          ? 'You have not written anything in the message yet. It will be scheduled to send blank.'
          : 'You have not written anything in the message yet.',
        confirmLabel: scheduleAt ? 'Schedule without text' : 'Send without text',
        cancelLabel: 'Cancel',
        onConfirm: proceed
      })
      return
    }

    proceed()
  }

  const sendShortcut = getEffectiveShortcut('send', settings?.shortcuts)

  // Always invoke the latest render's handlers from keydown so toggles like
  // includeSignature, includeQuotedInSend, and restoredQuotedHtml are never stale.
  const keyHandlersRef = useRef({ initiateSend, handleSafeClose })
  keyHandlersRef.current = { initiateSend, handleSafeClose }

  useEffect(() => {
    if (isMinimized || sendConfirm || settingsOpen || confirmDialogOpen) return
    const onKey = (e: KeyboardEvent) => {
      // Beside the list, keys pressed in the search box or a menu are not for the message
      if (inPane && !(e.target instanceof Node && dialogRef.current?.contains(e.target))) return
      if (matchesCombo(e, COMPOSER_SNIPPET_SHORTCUT)) {
        e.preventDefault()
        setShowAccountMenu(false)
        setShowAvailability(false)
        setShowSchedule(false)
        setShowLinkPopover(false)
        setShowEmojiPicker(false)
        setShowSnippets((v) => !v)
        return
      }
      if (matchesCombo(e, COMPOSER_AVAILABILITY_SHORTCUT)) {
        e.preventDefault()
        const sel = window.getSelection()
        if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
          savedRangeRef.current = sel.getRangeAt(0).cloneRange()
        } else {
          savedRangeRef.current = null
        }
        setShowAccountMenu(false)
        setShowSnippets(false)
        setShowSchedule(false)
        setShowLinkPopover(false)
        setShowEmojiPicker(false)
        setShowAvailability((v) => !v)
        return
      }
      if (matchesCombo(e, sendShortcut)) {
        e.preventDefault()
        keyHandlersRef.current.initiateSend()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (showAccountMenu || showSnippets || showAvailability || showSchedule || showLinkPopover || showEmojiPicker) {
          const shouldRefocusEditor = showEmojiPicker || showAvailability
          setShowAccountMenu(false)
          setShowSnippets(false)
          setShowAvailability(false)
          setShowSchedule(false)
          setShowLinkPopover(false)
          setShowEmojiPicker(false)
          if (shouldRefocusEditor) {
            const el = editorRef.current
            if (el) {
              el.focus()
              const sel = window.getSelection()
              if (
                sel &&
                savedRangeRef.current &&
                el.contains(savedRangeRef.current.startContainer) &&
                el.contains(savedRangeRef.current.endContainer)
              ) {
                sel.removeAllRanges()
                sel.addRange(savedRangeRef.current)
              }
            }
          }
        } else {
          void keyHandlersRef.current.handleSafeClose()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    isMinimized,
    inPane,
    sendConfirm,
    settingsOpen,
    confirmDialogOpen,
    sendShortcut,
    showAccountMenu,
    showSnippets,
    showAvailability,
    showSchedule,
    showLinkPopover,
    showEmojiPicker
  ])

  const runAIDraftInstruction = async (instruction: string) => {
    if (!instruction.trim() || aiLoading) return
    setAiLoading(true)
    try {
      const res = await window.glassmail.draftReply({
        accountId: activeAccount?.id || accountId,
        threadId: composer.replyToThreadId,
        recipientEmails: [
          ...mergeRecipients(toChips, toInput),
          ...mergeRecipients(ccChips, ccInput),
          ...mergeRecipients(bccChips, bccInput)
        ],
        instruction: instruction.trim()
      })
      if (res.error || !res.draft) {
        setAiProviderLabel(`${res.providerLabel}: ${res.error || 'No draft returned'}`)
        showToast(res.error || 'AI draft failed — check Settings › AI Providers', undefined, 7000)
      } else {
        setEditorHtml(plainTextToRichHtml(res.draft, { webImages: false }))
        setAiProviderLabel(res.providerLabel)
        setAiPrompt('')
      }
    } finally {
      setAiLoading(false)
    }
  }

  const handleAIDraftSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const base = aiPrompt.trim()
    if (!base) return
    const currentText = readBodyText().trim()
    const instruction = currentText ? `${base}\n\nCurrent draft to revise:\n${currentText}` : base
    void runAIDraftInstruction(instruction)
  }

  const syncFromEditorDom = useCallback(
    (options?: { checkHeldImages?: boolean }) => {
      const el = editorRef.current
      if (!el) return
      editorHtmlStaleRef.current = true
      bodyTextStaleRef.current = true
      const nextHasText = Boolean((el.textContent || '').replace(/\u00a0/g, ' ').trim())
      if (hasBodyTextRef.current !== nextHasText) {
        hasBodyTextRef.current = nextHasText
        setHasBodyText(nextHasText)
      }
      if (!hasEditorInputRef.current) {
        hasEditorInputRef.current = true
        setHasEditorInput(true)
      }
      if (options?.checkHeldImages || hasHeldImagesRef.current) {
        const nextHasHeld = Boolean(el.querySelector(HELD_IMAGE_SELECTOR))
        if (hasHeldImagesRef.current !== nextHasHeld) {
          hasHeldImagesRef.current = nextHasHeld
          setHasHeldImages(nextHasHeld)
        }
      }
      refreshFormatState()
      scheduleAutosaveRef.current()
    },
    [refreshFormatState]
  )

  const applyRichFormat = (cmd: 'bold' | 'italic' | 'list') => {
    const el = editorRef.current
    if (!el) return
    el.focus()
    document.execCommand(cmd === 'list' ? 'insertUnorderedList' : cmd, false)
    syncFromEditorDom()
  }

  const openLinkEditor = () => {
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange()
      setLinkLabel(sel.toString())
    } else {
      savedRangeRef.current = null
      setLinkLabel('')
    }
    setLinkUrl('https://')
    setShowAccountMenu(false)
    setShowSnippets(false)
    setShowAvailability(false)
    setShowSchedule(false)
    setShowEmojiPicker(false)
    setShowLinkPopover((v) => !v)
  }

  const toggleEmojiPicker = () => {
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange()
    } else if (!showEmojiPicker) {
      savedRangeRef.current = null
    }
    setShowAccountMenu(false)
    setShowSnippets(false)
    setShowAvailability(false)
    setShowSchedule(false)
    setShowLinkPopover(false)
    setShowEmojiPicker((v) => !v)
  }

  const toggleAvailabilityPicker = () => {
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange()
    } else if (!showAvailability) {
      savedRangeRef.current = null
    }
    setShowAccountMenu(false)
    setShowSnippets(false)
    setShowSchedule(false)
    setShowLinkPopover(false)
    setShowEmojiPicker(false)
    setShowAvailability((v) => !v)
  }

  const handleInsertAvailability = async (
    html: string,
    _plainText: string,
    slots: AvailabilitySlot[],
    createHolds: boolean,
    secondaryTimeZone?: string
  ) => {
    const safeHtml = sanitizeInsertedHtml(html)
    const el = editorRef.current
    if (
      el &&
      savedRangeRef.current &&
      el.contains(savedRangeRef.current.startContainer) &&
      el.contains(savedRangeRef.current.endContainer)
    ) {
      el.focus()
      const sel = window.getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(savedRangeRef.current)
      }
      const beforeHtml = el.innerHTML
      const inserted = document.execCommand('insertHTML', false, safeHtml)
      if (!inserted && el.innerHTML === beforeHtml) {
        const currentHtml = readBodyHtml()
        setEditorHtml(currentHtml ? `${currentHtml}<p><br></p>${safeHtml}` : safeHtml)
      } else {
        syncFromEditorDom()
      }
      savedRangeRef.current = null
    } else {
      const currentHtml = readBodyHtml()
      setEditorHtml(currentHtml ? `${currentHtml}<p><br></p>${safeHtml}` : safeHtml)
      el?.focus()
    }
    setShowAvailability(false)

    if (createHolds && slots.length > 0) {
      const targetAccountId = activeAccount?.id || accountId
      const recipients = mergeRecipients(toChips, toInput)
      const holdTitle = buildHoldTitle(subject, recipients)
      const { sessionId } = composer
      const accountAtInsert = latestDraftFieldsRef.current.accountId
      const isStillOpen = () => {
        const current = useAppStore.getState().composer
        return current.open && current.sessionId === sessionId
      }
      const pending: PendingHoldRequest = {
        sessionId,
        deliver: (batch) => {
          if (isStillOpen() && latestDraftFieldsRef.current.accountId === accountAtInsert) {
            setCreatedHoldBatches((prev) => [...prev, batch])
            return true
          }
          void window.glassmail.releaseSchedulingHolds(batch.id).catch(() => undefined)
          showToast(
            `Released ${batch.count} tentative ${batch.count === 1 ? 'hold' : 'holds'}: the message was closed or its account changed`,
            undefined,
            3500
          )
          return false
        }
      }
      pendingHoldsRef.current.add(pending)
      // Stored before the wait, while the message is certainly open: a crash then recovers text and holds,
      // and a message sent or discarded meanwhile is not written back
      writeAutosaveNow()
      try {
        const res = await window.glassmail.createSchedulingHolds({
          accountId: targetAccountId,
          threadId: composer.replyToThreadId || null,
          draftKey: autosaveKey,
          sentAt: null,
          subject: subject || '',
          recipients,
          title: holdTitle,
          timeZone: getLocalTimeZone(),
          secondaryTimeZone: secondaryTimeZone || null,
          slots: slots.map((s) => ({ startAt: s.startAt, endAt: s.endAt }))
        })
        if (res.ok && res.batch && res.created > 0) {
          if (!pending.deliver({ id: res.batch.id, count: res.created })) return
          if (res.failed === 0) {
            showToast(
              `Inserted ${slots.length} ${slots.length === 1 ? 'time' : 'times'} & held ${res.created} on calendar`,
              undefined,
              3500
            )
          } else {
            showToast(
              `Held ${res.created} of ${slots.length} times (${res.failed} could not be saved)`,
              undefined,
              4500
            )
          }
        } else if (isStillOpen()) {
          showToast(res.error || 'Inserted times, but calendar holds could not be created', undefined, 4000)
        }
      } catch {
        if (isStillOpen()) showToast('Inserted times, but calendar holds could not be created', undefined, 4000)
      } finally {
        pendingHoldsRef.current.delete(pending)
      }
    }
  }

  const totalCreatedHolds = createdHoldBatches.reduce((sum, b) => sum + b.count, 0)

  const handleReleaseCreatedHolds = async () => {
    if (createdHoldBatches.length === 0 || releasingHolds) return
    setReleasingHolds(true)
    try {
      let releasedTotal = 0
      const remaining: Array<{ id: string; count: number }> = []
      for (const b of createdHoldBatches) {
        const res = await window.glassmail.releaseSchedulingHolds(b.id)
        releasedTotal += res.releasedCount
        if (!res.ok) {
          remaining.push({ id: b.id, count: Math.max(1, res.failedCount) })
        }
      }
      setCreatedHoldBatches(remaining)
      if (remaining.length === 0) {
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

  const closeEmojiPickerAndFocusEditor = () => {
    setShowEmojiPicker(false)
    const el = editorRef.current
    if (!el) return
    el.focus()
    const sel = window.getSelection()
    if (
      sel &&
      savedRangeRef.current &&
      el.contains(savedRangeRef.current.startContainer) &&
      el.contains(savedRangeRef.current.endContainer)
    ) {
      sel.removeAllRanges()
      sel.addRange(savedRangeRef.current)
    }
  }

  const insertEmoji = (emoji: string, options: { keepOpen: boolean }) => {
    const el = editorRef.current
    if (!el) return
    el.focus()

    let targetRange: Range
    if (
      savedRangeRef.current &&
      el.contains(savedRangeRef.current.startContainer) &&
      el.contains(savedRangeRef.current.endContainer)
    ) {
      targetRange = savedRangeRef.current.cloneRange()
    } else {
      targetRange = document.createRange()
      targetRange.selectNodeContents(el)
      targetRange.collapse(false)
    }

    const nextRange = replaceRangeWithText(el, targetRange, emoji)
    savedRangeRef.current = nextRange
    syncFromEditorDom()

    if (!options.keepOpen) {
      setShowEmojiPicker(false)
    }
  }

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) return
    if (e.ctrlKey || e.metaKey || e.altKey) return

    const isSpace = e.key === ' '
    const isEnter = e.key === 'Enter'
    if (!isSpace && !isEnter) return

    const el = editorRef.current
    const sel = window.getSelection()
    if (!el || !sel || sel.rangeCount === 0) return

    const match = findEmoticonMatchAtRange(el, sel.getRangeAt(0))
    if (!match) return

    const tokenRange = document.createRange()
    tokenRange.setStart(match.textNode, match.startOffset)
    tokenRange.setEnd(match.textNode, match.endOffset)

    if (isSpace) {
      e.preventDefault()
      savedRangeRef.current = replaceRangeWithText(el, tokenRange, `${match.emoji} `)
      syncFromEditorDom()
    } else {
      // Preserve native Enter block/line-break handling right after the converted emoji
      savedRangeRef.current = replaceRangeWithText(el, tokenRange, match.emoji)
      syncFromEditorDom()
    }
  }

  const insertLink = (e: React.FormEvent) => {
    e.preventDefault()
    const rawUrl = linkUrl.trim()
    if (!rawUrl || rawUrl === 'https://') return
    const href = /^(https?:|mailto:)/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
    const el = editorRef.current
    if (!el) return
    el.focus()
    const sel = window.getSelection()
    if (savedRangeRef.current && sel) {
      sel.removeAllRanges()
      sel.addRange(savedRangeRef.current)
    }
    if (sel && sel.toString().trim()) {
      document.execCommand('createLink', false, href)
    } else {
      const label = escapeHtmlText(linkLabel.trim() || href)
      document.execCommand(
        'insertHTML',
        false,
        `<a href="${escapeHtmlText(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      )
    }
    setShowLinkPopover(false)
    syncFromEditorDom()
  }

  const accColor = activeAccount?.color || 'var(--accent)'
  const readerWidth = settings?.readerWidth || 'comfortable'
  const modeLabel =
    composer.mode === 'new'
      ? 'New message'
      : composer.mode === 'forward'
        ? 'Forward'
        : composer.mode === 'replyAll'
          ? 'Reply all'
          : 'Reply'

  const targetEmail = (composer.quotedMessage?.fromEmail || extractEmail(toChips[0] || toInput || '')).toLowerCase()
  const alwaysList = settings?.autopilot?.preDraftAlwaysSenders || []
  const isAlwaysAutoDraft = Boolean(targetEmail && alwaysList.some((s) => s.toLowerCase() === targetEmail))

  // Compact 1-row AI pills (3 high-value options)
  const quickChips = hasBodyText
    ? [
        { label: 'Shorter', prompt: 'Make this draft noticeably shorter and tighter while keeping the same voice and meaning.' },
        { label: 'Warmer', prompt: 'Rewrite this draft in a warmer, friendlier tone while staying natural and concise.' },
        { label: 'Polish', prompt: 'Polish grammar, clarity, and flow of this draft without changing my voice.' }
      ]
    : composer.replyToThreadId
      ? [
          { label: 'Draft reply', prompt: 'Draft a concise, natural, voice-matched reply to this email.' },
          { label: 'Sounds good', prompt: 'Reply concisely confirming that this sounds good and I am aligned.' },
          { label: 'Ask details', prompt: 'Reply briefly asking a clarifying follow-up question.' }
        ]
      : []

  const nextMondayMorning = () => {
    const d = new Date()
    const daysToMon = (1 - d.getDay() + 7) % 7 || 7
    d.setDate(d.getDate() + daysToMon)
    d.setHours(8, 0, 0, 0)
    return d.getTime()
  }

  const startHeaderDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (e.button !== 0 || target.closest('button, input, select, a, [data-no-drag="true"]')) return
    if (inPane) {
      e.preventDefault() // the double-click that opens the window keeps the caret in the text
      return
    }
    if (expanded) return
    const rect = dialogRef.current?.getBoundingClientRect()
    if (!rect) return

    e.preventDefault()
    const offsetX = e.clientX - rect.left
    const offsetY = e.clientY - rect.top
    const width = rect.width
    const height = rect.height
    didDragRef.current = false
    setIsDragging(true)

    let latest: ComposerPos = { x: Math.round(rect.left), y: Math.round(rect.top) }

    const onMove = (ev: MouseEvent) => {
      didDragRef.current = true
      latest = clampComposerPos({ x: ev.clientX - offsetX, y: ev.clientY - offsetY }, width, height)
      setPosition(latest)
    }

    const onUp = () => {
      setIsDragging(false)
      if (didDragRef.current) {
        try {
          localStorage.setItem(COMPOSER_POS_KEY, JSON.stringify(latest))
        } catch {
          // ignore storage quota errors
        }
        setTimeout(() => {
          didDragRef.current = false
        }, 50)
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startResize = (dir: ResizeDirection, e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || expanded) return
    const rect = dialogRef.current?.getBoundingClientRect()
    if (!rect) return

    e.preventDefault()
    e.stopPropagation()

    const startX = e.clientX
    const startY = e.clientY
    const startLeft = rect.left
    const startTop = rect.top
    const startRight = rect.right
    const startBottom = rect.bottom
    const startW = rect.width
    const startH = rect.height
    const maxW = Math.max(MIN_COMPOSER_WIDTH, window.innerWidth - 24)
    const maxH = Math.max(MIN_COMPOSER_HEIGHT, window.innerHeight - 24)

    didDragRef.current = false
    setIsResizing(true)

    let latestSize: ComposerSize = { width: Math.round(startW), height: Math.round(startH) }
    let latestPos: ComposerPos = { x: Math.round(startLeft), y: Math.round(startTop) }
    const moveOrigin = Boolean(position) || dir.includes('w') || dir.includes('n')

    const onMove = (ev: MouseEvent) => {
      didDragRef.current = true
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY

      let nextW = startW
      let nextH = startH
      let nextLeft = startLeft
      let nextTop = startTop

      if (dir.includes('e')) {
        nextW = Math.min(Math.max(MIN_COMPOSER_WIDTH, startW + dx), Math.min(maxW, window.innerWidth - startLeft - 12))
      }
      if (dir.includes('w')) {
        const clampedLeft = Math.max(12, Math.min(startLeft + dx, startRight - MIN_COMPOSER_WIDTH))
        nextW = Math.min(maxW, startRight - clampedLeft)
        nextLeft = startRight - nextW
      }
      if (dir.includes('s')) {
        nextH = Math.min(Math.max(MIN_COMPOSER_HEIGHT, startH + dy), Math.min(maxH, window.innerHeight - startTop - 12))
      }
      if (dir.includes('n')) {
        const clampedTop = Math.max(12, Math.min(startTop + dy, startBottom - MIN_COMPOSER_HEIGHT))
        nextH = Math.min(maxH, startBottom - clampedTop)
        nextTop = startBottom - nextH
      }

      latestSize = { width: Math.round(nextW), height: Math.round(nextH) }
      setSize(latestSize)
      if (moveOrigin) {
        latestPos = clampComposerPos({ x: nextLeft, y: nextTop }, latestSize.width, latestSize.height)
        setPosition(latestPos)
      }
    }

    const onUp = () => {
      setIsResizing(false)
      if (didDragRef.current) {
        try {
          localStorage.setItem(COMPOSER_SIZE_KEY, JSON.stringify(latestSize))
          if (moveOrigin) {
            localStorage.setItem(COMPOSER_POS_KEY, JSON.stringify(latestPos))
          }
        } catch {
          // ignore storage quota errors
        }
        setTimeout(() => {
          didDragRef.current = false
        }, 50)
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.closest('button, input, select, a, [data-no-drag="true"]')) return
    if (inPane) {
      setComposerPopout(true)
      return
    }
    setPosition(null)
    setSize(null)
    try {
      localStorage.removeItem(COMPOSER_POS_KEY)
      localStorage.removeItem(COMPOSER_SIZE_KEY)
    } catch {
      // ignore
    }
  }

  const useCustomPos = Boolean(position && !expanded && !inPane)
  const useCustomSize = Boolean(size && !expanded && !inPane)
  const clampedSize = useCustomSize && size ? clampComposerSize(size) : null
  const isInteracting = isDragging || isResizing
  const minimizedRecipients = mergeRecipients(toChips, toInput)
  const minimizedTitle = subject.trim() || (composer.mode === 'new' ? 'New message' : modeLabel)
  const minimizedSubtitle = (() => {
    const parts: string[] = []
    if (minimizedRecipients.length > 0) {
      parts.push(
        minimizedRecipients.length > 1
          ? `To: ${minimizedRecipients[0]} +${minimizedRecipients.length - 1}`
          : `To: ${minimizedRecipients[0]}`
      )
    }
    if (attachments.length > 0) {
      parts.push(attachments.length === 1 ? '1 attachment' : `${attachments.length} attachments`)
    }
    if (parts.length === 0) {
      parts.push('Draft')
    }
    return parts.join(' · ')
  })()
  const minimizedBottomClass = settings?.uiTheme === 'outlook-classic' ? 'bottom-9' : 'bottom-4'

  const pillGroup = 'relative inline-flex shrink-0 items-center gap-0.5 rounded-full border p-[3px]'
  const pillGroupStyle = { background: inPane ? 'var(--bg-elevated)' : 'var(--bg-main)', borderColor: 'var(--border-strong)' }
  const pillButton =
    'inline-flex h-8 items-center gap-2 rounded-full px-2.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] @[640px]:px-3'
  const wideLabel = 'hidden @[640px]:inline'
  const windowButton = 'rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]'

  const accountPicker = (
    <div className={`relative min-w-0 ${inPane ? '-ml-2' : ''}`}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          setShowSnippets(false)
          setShowAvailability(false)
          setShowSchedule(false)
          setShowLinkPopover(false)
          setShowEmojiPicker(false)
          setShowAccountMenu((v) => !v)
        }}
        className={`inline-flex max-w-full items-center gap-2 rounded-full text-[13px] transition hover:bg-[var(--bg-hover)] ${
          inPane ? 'px-2 py-1' : 'border px-3 py-1.5'
        }`}
        style={inPane ? undefined : { background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        title="Switch sending account"
        aria-label="Switch sending account"
      >
        {activeAccount && <AccountBadge icon={activeAccount.icon} color={activeAccount.color} size="xs" />}
        <span className="truncate font-semibold" style={{ color: 'var(--text-primary)' }}>
          {activeAccount?.name || 'Select account'}
        </span>
        {activeAccount?.email && (
          <span className="hidden truncate text-[12px] @[460px]:inline" style={{ color: 'var(--text-muted)' }}>
            {activeAccount.email}
          </span>
        )}
        <ChevronDown size={13} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
      </button>

      {showAccountMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute left-0 top-10 z-30 w-72 rounded-xl border p-1.5 shadow-2xl"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Send from
          </div>
          {accounts.map((a) => {
            const selected = a.id === activeAccount?.id
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => {
                  const prevAccountId = activeAccount?.id || accountId
                  if (a.id !== prevAccountId && createdHoldBatches.length > 0) {
                    const stale = [...createdHoldBatches]
                    const total = stale.reduce((sum, b) => sum + b.count, 0)
                    setCreatedHoldBatches([])
                    void Promise.allSettled(stale.map((b) => window.glassmail.releaseSchedulingHolds(b.id)))
                    showToast(
                      `Released ${total} tentative ${total === 1 ? 'hold' : 'holds'} from previous account`,
                      undefined,
                      3500
                    )
                  }
                  setAccountId(a.id)
                  setIncludeSignature(isAccountSignatureEnabled(a, settings))
                  setShowAccountMenu(false)
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: selected
                    ? `linear-gradient(90deg, color-mix(in srgb, ${a.color} 14%, transparent) 0%, transparent 100%)`
                    : undefined
                }}
              >
                <AccountBadge icon={a.icon} color={a.color} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {a.name}
                  </div>
                  <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {a.email}
                  </div>
                </div>
                {selected && <Check size={14} style={{ color: 'var(--accent)' }} />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )

  const aiShortcuts = (
    <>
      {!aiUnconfigured && settings && targetEmail && isValidEmailAddress(targetEmail) && (
        <button
          type="button"
          onClick={async () => {
            const prevSettings = settings
            const nextAlways = isAlwaysAutoDraft
              ? alwaysList.filter((s) => s.toLowerCase() !== targetEmail)
              : Array.from(new Set([...alwaysList, targetEmail]))
            const nextExcluded = (settings.autopilot?.preDraftExcludedSenders || []).filter(
              (s) => s.toLowerCase() !== targetEmail
            )
            await saveSettings({
              ...settings,
              autopilot: {
                ...settings.autopilot,
                autoPreDraftPeople: Boolean(settings.autopilot?.autoPreDraftPeople),
                preDraftDisabledAccountIds: settings.autopilot?.preDraftDisabledAccountIds || [],
                preDraftAlwaysSenders: nextAlways,
                preDraftExcludedSenders: isAlwaysAutoDraft
                  ? settings.autopilot?.preDraftExcludedSenders || []
                  : nextExcluded,
                waitingDismissedThreadIds: settings.autopilot?.waitingDismissedThreadIds || [],
                autoClean2FAHours: settings.autopilot?.autoClean2FAHours ?? null
              }
            })
            showToast(
              isAlwaysAutoDraft
                ? `Removed ${targetEmail} from Autopilot pre-drafts`
                : `Autopilot will pre-draft replies for ${targetEmail}`,
              async () => {
                await saveSettings(prevSettings)
              }
            )
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{
            borderColor: isAlwaysAutoDraft ? 'var(--accent)' : 'var(--border-subtle)',
            background: isAlwaysAutoDraft ? 'var(--accent-soft)' : 'transparent',
            color: isAlwaysAutoDraft ? 'var(--accent-text)' : 'var(--text-muted)'
          }}
          title={
            isAlwaysAutoDraft
              ? `Autopilot automatically pre-drafts replies for ${targetEmail} — click to turn off`
              : `Tell Autopilot to automatically pre-draft future replies for ${targetEmail}`
          }
          aria-pressed={isAlwaysAutoDraft}
        >
          <Sparkles size={10} fill={isAlwaysAutoDraft ? 'currentColor' : 'none'} />
          <span>{isAlwaysAutoDraft ? 'Auto-draft on' : 'Auto-draft'}</span>
        </button>
      )}
      {aiUnconfigured && (
        <button
          type="button"
          data-testid="composer-ai-settings-link"
          onClick={() => openSettings('ai')}
          className="mr-1 shrink-0 rounded-lg px-2 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{ color: 'var(--text-muted)' }}
          title="Open Settings › AI Providers to turn on AI writing help"
        >
          Set up AI
        </button>
      )}
    </>
  )

  const sendButton = (
    <div className="relative shrink-0">
      <div className="inline-flex h-[38px] items-stretch overflow-hidden rounded-full" style={{ background: 'var(--accent-btn)' }}>
        <button
          type="button"
          onClick={() => initiateSend()}
          className="inline-flex items-center gap-2 pl-4 pr-3 text-[13px] font-semibold text-white transition hover:brightness-110"
          title={`Send (${formatComboForDisplay(sendShortcut)})`}
        >
          <Send size={14} />
          <span>Send</span>
        </button>
        <div className="my-2.5 w-px bg-white/30" />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            setShowAccountMenu(false)
            setShowSnippets(false)
            setShowAvailability(false)
            setShowLinkPopover(false)
            setShowEmojiPicker(false)
            setShowSchedule((v) => !v)
          }}
          className="flex items-center justify-center pl-2 pr-3 text-white transition hover:brightness-110"
          title="Schedule send"
          aria-label="Schedule send"
        >
          <ChevronDown size={14} />
        </button>
      </div>

      {showSchedule && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`absolute z-30 w-52 rounded-xl border p-1.5 shadow-2xl ${inPane ? 'left-0 top-full mt-2' : 'bottom-full right-0 mb-2'}`}
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <div className="flex items-center gap-1.5 px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            <Clock size={11} /> Schedule send
          </div>
          <button
            type="button"
            onClick={() => initiateSend(Date.now() + 3 * 3600_000)}
            className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
          >
            In 3 hours
          </button>
          <button
            type="button"
            onClick={() => {
              const d = new Date()
              d.setDate(d.getDate() + 1)
              d.setHours(8, 0, 0, 0)
              initiateSend(d.getTime())
            }}
            className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
          >
            Tomorrow · {formatMinuteOfDay(8 * 60, regionLocale())}
          </button>
          <button
            type="button"
            onClick={() => initiateSend(nextMondayMorning())}
            className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
          >
            Monday · {formatMinuteOfDay(8 * 60, regionLocale())}
          </button>
        </div>
      )}
    </div>
  )

  const insertButtons = (
    <>
      <button
        type="button"
        onClick={async () => {
          const picked = await window.glassmail.pickAttachmentFiles()
          if (picked.length > 0) {
            setAttachments((prev) => [...prev, ...picked])
          }
        }}
        className={pillButton}
        style={{ color: 'var(--text-primary)' }}
        title="Attach files"
        aria-label="Attach files"
      >
        <Paperclip size={14} />
        <span className={wideLabel}>Attach</span>
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          setShowAccountMenu(false)
          setShowAvailability(false)
          setShowSchedule(false)
          setShowLinkPopover(false)
          setShowEmojiPicker(false)
          setShowSnippets((v) => !v)
        }}
        className={pillButton}
        style={{
          background: showSnippets ? 'var(--bg-hover)' : 'transparent',
          color: 'var(--text-primary)'
        }}
        aria-label="Snippets"
        title={`Insert Snippet (${formatComboForDisplay(COMPOSER_SNIPPET_SHORTCUT)})`}
      >
        <BookOpen size={14} />
        <span className={wideLabel}>Snippets</span>
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation()
          toggleAvailabilityPicker()
        }}
        className={pillButton}
        style={{
          background: showAvailability ? 'var(--bg-hover)' : 'transparent',
          color: showAvailability ? 'var(--accent-text)' : 'var(--text-primary)'
        }}
        aria-label="Share availability"
        title={`Share availability (${formatComboForDisplay(COMPOSER_AVAILABILITY_SHORTCUT)})`}
      >
        <CalendarClock size={14} />
        <span className={wideLabel}>Times</span>
      </button>
      {totalCreatedHolds > 0 && (
        <button
          type="button"
          disabled={releasingHolds}
          onClick={() => void handleReleaseCreatedHolds()}
          className="inline-flex h-7 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'var(--accent-soft)',
            color: 'var(--accent-text)'
          }}
          title="Release the tentative calendar holds created for this draft"
        >
          <span>{totalCreatedHolds} held</span>
          <X size={11} />
        </button>
      )}

      {showSnippets && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`absolute left-0 z-30 w-80 rounded-xl border p-2 shadow-2xl ${inPane ? 'top-full mt-2' : 'bottom-full mb-2'}`}
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <div
            className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Snippets</span>
            <button
              type="button"
              onClick={() => setShowSnippets(false)}
              className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              aria-label="Close snippets"
            >
              <X size={12} />
            </button>
          </div>
          {snippets.length === 0 ? (
            <div className="px-2 py-3 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              No snippets yet — add reusable replies in Settings.
            </div>
          ) : (
            <div className="max-h-56 space-y-0.5 overflow-y-auto">
              {snippets.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    const currentHtml = readBodyHtml()
                    const extra = sanitizeInsertedHtml(plainTextToRichHtml(s.body))
                    setEditorHtml(currentHtml ? `${currentHtml}<p><br></p>${extra}` : extra)
                    setShowSnippets(false)
                  }}
                  className="block w-full rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="text-[12.5px] font-medium">{s.title}</div>
                  <div className="truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {s.body}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  )

  const saveDraftButton = (
    <button
      type="button"
      onClick={() => closeIntoDrafts(true)}
      className={pillButton}
      style={{ color: 'var(--text-primary)' }}
      title="Save to Drafts folder"
      aria-label="Save draft"
    >
      <FileText size={14} />
      <span className={wideLabel}>Save draft</span>
    </button>
  )

  const discardButton = (
    <button
      type="button"
      onClick={handleDiscardDraft}
      className={`inline-flex shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)] hover:text-[var(--danger)] ${
        inPane ? 'h-[40px] w-[40px] border border-[var(--border-strong)] bg-[var(--bg-elevated)]' : 'h-8 w-8'
      }`}
      style={{ color: 'var(--text-secondary)' }}
      title="Discard draft"
      aria-label="Discard draft"
    >
      <Trash2 size={15} />
    </button>
  )

  const saveStatusText = saveStatus !== 'idle' && (
    <span className="hidden truncate text-[12px] @[560px]:inline" style={{ color: 'var(--text-muted)' }}>
      {saveStatus === 'saving' ? 'Saving…' : saveStatus === 'restored' ? 'Draft restored' : 'Draft saved'}
    </span>
  )

  const formatButtons = (
    <div className={`composer-format ${pillGroup}`} style={pillGroupStyle}>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyRichFormat('bold')}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
        style={{
          background: fmtActive.bold ? 'var(--accent-soft)' : undefined,
          color: fmtActive.bold ? 'var(--accent-text)' : 'var(--text-secondary)'
        }}
        title={`Bold (${modKeyPrefix}B)`}
        aria-label="Bold"
        aria-pressed={fmtActive.bold}
      >
        <Bold size={14} />
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyRichFormat('italic')}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
        style={{
          background: fmtActive.italic ? 'var(--accent-soft)' : undefined,
          color: fmtActive.italic ? 'var(--accent-text)' : 'var(--text-secondary)'
        }}
        title={`Italic (${modKeyPrefix}I)`}
        aria-label="Italic"
        aria-pressed={fmtActive.italic}
      >
        <Italic size={14} />
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyRichFormat('list')}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
        style={{
          background: fmtActive.list ? 'var(--accent-soft)' : undefined,
          color: fmtActive.list ? 'var(--accent-text)' : 'var(--text-secondary)'
        }}
        title="Bullet list"
        aria-label="Bullet list"
        aria-pressed={fmtActive.list}
      >
        <List size={14} />
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={openLinkEditor}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
        style={{
          background: showLinkPopover ? 'var(--accent-soft)' : undefined,
          color: showLinkPopover ? 'var(--accent-text)' : 'var(--text-secondary)'
        }}
        title="Insert link"
        aria-label="Insert link"
      >
        <Link2 size={14} />
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation()
          toggleEmojiPicker()
        }}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
        style={{
          background: showEmojiPicker ? 'var(--accent-soft)' : undefined,
          color: showEmojiPicker ? 'var(--accent-text)' : 'var(--text-secondary)'
        }}
        title="Insert emoji"
        aria-label="Insert emoji"
        aria-expanded={showEmojiPicker}
        aria-haspopup="dialog"
      >
        <Smile size={14} />
      </button>
    </div>
  )

  const windowButtons = (
    <div className="flex shrink-0 items-center gap-0.5" style={{ color: 'var(--text-secondary)' }}>
      <button type="button" onClick={handleMinimize} className={windowButton} title="Minimize draft" aria-label="Minimize composer">
        <Minus size={14} />
      </button>
      {readingPane && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setComposerPopout(inPane)}
          className={windowButton}
          title={inPane ? 'Open in a window' : 'Move to the reading pane'}
          aria-label={inPane ? 'Open in a window' : 'Move to the reading pane'}
        >
          {inPane ? <PictureInPicture2 size={14} /> : <PanelRight size={14} />}
        </button>
      )}
      {!inPane && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className={windowButton}
          title={expanded ? 'Compact view' : 'Expand composer'}
          aria-label={expanded ? 'Compact composer view' : 'Expand composer'}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
      )}
      <button
        type="button"
        onClick={() => void handleSafeClose()}
        className={windowButton}
        title={isLikelyDirty ? 'Save draft & close (Esc)' : 'Close (Esc)'}
        aria-label="Close composer"
      >
        <X size={16} />
      </button>
    </div>
  )

  return (
    <>
      <div
        data-testid="composer-backdrop"
        aria-hidden={isMinimized || undefined}
        className={
          isMinimized
            ? 'hidden'
            : inPane
              ? 'contents'
              : `fixed inset-0 z-50 bg-black/14 ${useCustomPos ? '' : 'flex items-center justify-center p-5'}`
        }
        onClick={() => {
          if (inPane || didDragRef.current) return
          void handleSafeClose()
        }}
      >
      <div
        ref={dialogRef}
        role={inPane ? 'region' : 'dialog'}
        aria-modal={inPane ? undefined : 'true'}
        aria-label={modeLabel}
        data-composer-layout={inPane ? 'pane' : 'window'}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation()
          if (showAccountMenu) setShowAccountMenu(false)
          if (showSnippets) setShowSnippets(false)
          if (showAvailability) setShowAvailability(false)
          if (showSchedule) setShowSchedule(false)
          if (showEmojiPicker) setShowEmojiPicker(false)
        }}
        className={`quiet-focus @container flex flex-col overflow-hidden ${
          inPane
            ? 'composer-in-pane z-10'
            : `rounded-[20px] border ${isInteracting ? 'transition-none select-none' : 'transition-shadow duration-150'} ${
                expanded
                  ? 'relative h-[88vh] w-full max-w-[980px]'
                  : `${useCustomPos ? 'fixed' : 'relative'} ${useCustomSize ? '' : 'h-[80vh] max-h-[740px] w-[min(860px,calc(100vw-40px))]'}`
              }`
        }`}
        style={
          inPane
            ? { background: 'var(--bg-main)', color: 'var(--text-primary)' }
            : {
                left: useCustomPos && position ? position.x : undefined,
                top: useCustomPos && position ? position.y : undefined,
                width: clampedSize ? clampedSize.width : undefined,
                height: clampedSize ? clampedSize.height : undefined,
                background: 'var(--bg-sidebar)',
                borderColor: 'var(--border-strong)',
                boxShadow: isInteracting
                  ? '0 30px 80px -10px rgba(0, 0, 0, 0.34), 0 8px 24px rgba(0, 0, 0, 0.16)'
                  : '0 24px 70px -12px rgba(0, 0, 0, 0.28), 0 4px 18px rgba(0, 0, 0, 0.12)'
              }
        }
      >
        {/* In the pane the actions, as on an open email; in the window its title */}
        <div
          data-testid="composer-header"
          onMouseDown={startHeaderDrag}
          onDoubleClick={handleHeaderDoubleClick}
          className={`relative z-20 flex shrink-0 select-none items-center gap-2 ${
            inPane
              ? 'border-b px-4 py-2.5 @[640px]:px-5'
              : `px-4 py-2.5 ${expanded ? '' : isDragging ? 'cursor-grabbing' : 'cursor-grab'}`
          }`}
          style={{ borderColor: 'var(--border-subtle)' }}
          title={
            inPane
              ? 'Double-click to open in a window'
              : expanded
                ? undefined
                : 'Drag to move · Double-click to reset size & position'
          }
        >
          {inPane ? (
            <>
              {sendButton}
              <div className={pillGroup} style={pillGroupStyle}>
                {insertButtons}
                {saveDraftButton}
              </div>
              {discardButton}
            </>
          ) : (
            <>
              <span className="mr-1 shrink-0 text-[14px] font-semibold">{modeLabel}</span>
              {accountPicker}
            </>
          )}
          <span className="min-w-0 flex-1" />
          {inPane ? saveStatusText : aiShortcuts}
          {windowButtons}
        </div>

        <div
          className={
            inPane
              ? `mx-auto flex min-h-0 w-full flex-1 flex-col pb-4 pt-5 ${readerWidth === 'wide' ? 'px-6' : 'px-4 @[640px]:px-8'}`
              : 'mx-3 flex min-h-0 flex-1 flex-col rounded-[14px] border'
          }
          style={
            inPane
              ? { maxWidth: readerWidth === 'narrow' ? 704 : readerWidth === 'wide' ? undefined : 944 }
              : { background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }
          }
        >
          {/* The letter. In the pane it is a card with the subject above it, like a conversation; the subject stays
              after the recipients in the markup, so Tab goes to it from there in both layouts. */}
          <div
            className={`flex min-h-0 flex-1 flex-col ${inPane ? 'relative mt-11 rounded-2xl border' : ''}`}
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="shrink-0 px-5 pt-3">
              {inPane && (
                <div className="flex items-center justify-between gap-2">
                  {accountPicker}
                  <div className="flex shrink-0 items-center gap-1">{aiShortcuts}</div>
                </div>
              )}
              <RecipientChipInput
                label="To"
                chips={toChips}
                input={toInput}
                placeholder="Add recipients…"
                onChipsChange={setToChips}
                onInputChange={setToInput}
                externalInputRef={toInputRef}
                rightSlot={
                  (!showCc || !showBcc) && (
                    <div className="flex items-center gap-1 text-[12.5px]">
                      {!showCc && (
                        <button
                          type="button"
                          onClick={() => setShowCc(true)}
                          className="rounded-full px-2 py-0.5 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          Cc
                        </button>
                      )}
                      {!showBcc && (
                        <button
                          type="button"
                          onClick={() => setShowBcc(true)}
                          className="rounded-full px-2 py-0.5 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          Bcc
                        </button>
                      )}
                    </div>
                  )
                }
              />
              {showCc && (
                <RecipientChipInput
                  label="Cc"
                  chips={ccChips}
                  input={ccInput}
                  placeholder="Add Cc…"
                  onChipsChange={setCcChips}
                  onInputChange={setCcInput}
                />
              )}
              {showBcc && (
                <RecipientChipInput
                  label="Bcc"
                  chips={bccChips}
                  input={bccInput}
                  placeholder="Add Bcc…"
                  onChipsChange={setBccChips}
                  onInputChange={setBccInput}
                />
              )}
            </div>

            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              onKeyDown={(e) => {
                // On to the message; Shift+Tab from there comes back
                if (e.key !== 'Tab' || e.shiftKey || !editorRef.current) return
                e.preventDefault()
                editorRef.current.focus()
              }}
              placeholder="Subject"
              aria-label="Subject"
              className={`quiet-focus bg-transparent font-semibold tracking-tight outline-none placeholder:font-normal placeholder:text-[var(--text-muted)] ${
                inPane ? 'absolute inset-x-0 -top-11 h-8 w-full text-[20px]' : 'mt-1.5 shrink-0 px-5 py-1 text-[18px]'
              }`}
            />

            <div
              className="relative flex min-h-0 flex-1 flex-col overflow-y-auto"
              onClick={(e) => {
                if (e.target === e.currentTarget) placeCaret(null)
              }}
            >
              {hasHeldImages && (
                <div
                  className="mx-5 mt-3 flex flex-wrap items-center gap-2 self-start rounded-xl border px-3 py-1.5 text-[12px]"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                >
                  <ImageOff size={14} className="shrink-0" />
                  <span>Images hidden. They stay in the message.</span>
                  <button
                    type="button"
                    onClick={() => {
                      loadHeldImages(editorRef.current!)
                      hasHeldImagesRef.current = false
                      setHasHeldImages(false)
                    }}
                    className="shrink-0 rounded-lg px-2 py-0.5 font-semibold transition hover:opacity-80"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    Load images
                  </button>
                </div>
              )}

              <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-label="Message body"
                data-placeholder="Write your message…"
                onInput={() => syncFromEditorDom()}
                onKeyDown={handleEditorKeyDown}
                onCompositionStart={() => {
                  isComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false
                }}
                onKeyUp={refreshFormatState}
                onMouseUp={refreshFormatState}
                onPaste={(e) => {
                  const html = e.clipboardData.getData('text/html')
                  if (html) {
                    e.preventDefault()
                    document.execCommand('insertHTML', false, editorView(sanitizeInsertedHtml(html)))
                    syncFromEditorDom({ checkHeldImages: true })
                    return
                  }
                  const plain = e.clipboardData.getData('text/plain')
                  if (plain && /\r?\n/.test(plain)) {
                    e.preventDefault()
                    const formatted = sanitizeInsertedHtml(plainTextToRichHtml(plain))
                    document.execCommand('insertHTML', false, formatted)
                    syncFromEditorDom()
                  }
                }}
                onDragStart={() => {
                  dragFromEditorRef.current = true
                }}
                onDragEnd={() => {
                  dragFromEditorRef.current = false
                }}
                onDrop={(e) => {
                  // HTML dropped from outside takes the same path as pasted HTML. Files, plain text and
                  // text dragged within the editor keep the default behaviour.
                  const html = e.dataTransfer.getData('text/html')
                  if (!html || dragFromEditorRef.current) return
                  e.preventDefault()
                  editorRef.current?.focus()
                  const range = document.caretRangeFromPoint(e.clientX, e.clientY)
                  const sel = window.getSelection()
                  if (range && sel) {
                    sel.removeAllRanges()
                    sel.addRange(range)
                  }
                  document.execCommand('insertHTML', false, editorView(sanitizeInsertedHtml(html)))
                  syncFromEditorDom({ checkHeldImages: true })
                }}
                className={`composer-editor px-5 pb-3 pt-4 ${hasQuoted || sanitizedSignaturePreview ? 'min-h-[96px] shrink-0' : 'min-h-[160px] flex-1'}`}
              />

              {sanitizedSignaturePreview && (
                <div data-testid="composer-signature-preview" className="mx-5 mb-4 flex shrink-0 items-start justify-between gap-4">
                  {includeSignature ? (
                    <div
                      className="composer-editor min-w-0 flex-1"
                      style={{ color: 'var(--text-secondary)' }}
                      dangerouslySetInnerHTML={{ __html: sanitizedSignaturePreview }}
                    />
                  ) : (
                    <span className="flex-1" />
                  )}
                  <label
                    className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <input
                      type="checkbox"
                      checked={includeSignature}
                      onChange={(e) => setIncludeSignature(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                    />
                    Include signature
                  </label>
                </div>
              )}

              {(composer.quotedMessage || restoredQuotedHtml) && (
                <div
                  data-testid="composer-quoted-section"
                  className="mx-5 mb-4 mt-2 flex flex-1 flex-col border-t"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div
                    className="flex items-center justify-between gap-2 py-2.5 text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <button
                      type="button"
                      onClick={() => setShowQuotedPreview((v) => !v)}
                      className="flex min-w-0 items-center gap-1.5 font-medium transition hover:text-[var(--text-primary)]"
                    >
                      {showQuotedPreview ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span className="truncate">
                        {composer.quotedMessage ? (
                          composer.quotedMessage.isForward ? (
                            <>
                              Forwarded message from{' '}
                              <strong style={{ color: 'var(--text-primary)' }}>{composer.quotedMessage.fromName}</strong>
                            </>
                          ) : (
                            <>
                              On{' '}
                              {new Date(composer.quotedMessage.date).toLocaleString(regionLocale(), {
                                month: 'short',
                                day: 'numeric',
                                hour: 'numeric',
                                minute: '2-digit'
                              })}
                              , <strong style={{ color: 'var(--text-primary)' }}>{composer.quotedMessage.fromName}</strong> wrote
                            </>
                          )
                        ) : (
                          'Quoted original message'
                        )}
                      </span>
                    </button>
                    <label
                      className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px]"
                      style={{ color: 'var(--text-muted)' }}
                      title="Append the original email below your reply when sending"
                    >
                      <input
                        type="checkbox"
                        checked={includeQuotedInSend}
                        onChange={(e) => setIncludeQuotedInSend(e.target.checked)}
                        className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                      />
                      Include original
                    </label>
                  </div>
                  {showQuotedPreview && (
                    <div
                      className="mb-3 select-text border-l-2 pl-3.5 text-[12.5px]"
                      style={{ borderColor: 'var(--border-strong)' }}
                    >
                      {composer.quotedMessage ? (
                        <EmailHtmlBody
                          html={composer.quotedMessage.bodyHtml}
                          message={quotedPreviewMessage}
                          scale={0.94}
                        />
                      ) : (
                        <EmailHtmlBody html={restoredQuotedHtml} scale={0.94} />
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Inline Insert Link Popover */}
              {showLinkPopover && (
                <form
                  onSubmit={insertLink}
                  onClick={(e) => e.stopPropagation()}
                  className="sticky bottom-3 left-5 z-20 mx-5 mb-2 flex w-[360px] max-w-[calc(100%-40px)] flex-col gap-2 rounded-xl border p-3 shadow-2xl"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                >
                  <div className="flex items-center justify-between text-[11.5px] font-semibold">
                    <span>Insert link</span>
                    <button
                      type="button"
                      onClick={() => setShowLinkPopover(false)}
                      className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                      aria-label="Close insert link"
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <input
                    autoFocus
                    value={linkUrl}
                    onChange={(e) => setLinkUrl(e.target.value)}
                    placeholder="https://example.com"
                    className="rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                  />
                  {!savedRangeRef.current?.toString() && (
                    <input
                      value={linkLabel}
                      onChange={(e) => setLinkLabel(e.target.value)}
                      placeholder="Display text (optional)"
                      className="rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                    />
                  )}
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setShowLinkPopover(false)}
                      className="rounded-lg px-2.5 py-1 text-[11.5px] hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="rounded-lg px-3 py-1 text-[11.5px] font-semibold text-white"
                      style={{ background: 'var(--accent-btn)' }}
                    >
                      Insert
                    </button>
                  </div>
                </form>
              )}
            </div>

            {attachments.length > 0 && (
              <div
                className="flex shrink-0 flex-wrap items-center gap-2 px-5 pb-3 pt-1"
              >
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="inline-flex max-w-[290px] items-center gap-1 rounded-xl border transition hover:border-[var(--accent)]"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await window.glassmail.openAttachment({
                          accountId: activeAccount?.id || accountId,
                          filename: att.filename,
                          localPath: att.localPath,
                          remoteMessageId: att.remoteMessageId,
                          remoteAttachmentId: att.remoteAttachmentId,
                          forwardOf: att.forwardOf
                        })
                        if (!res.ok) {
                          showToast(res.error || `Could not open ${displayFileName(att.filename)}`, undefined, 4000)
                        }
                      }}
                      className="inline-flex min-w-0 items-center gap-1.5 py-1 pl-2.5 pr-1 text-left text-[12px] hover:underline"
                      title={`Click to open ${displayFileName(att.filename)}`}
                    >
                      <Paperclip size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                      <span className="truncate font-medium">{displayFileName(att.filename)}</span>
                      <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {att.size >= 1024 * 1024
                          ? `${(att.size / (1024 * 1024)).toFixed(1)} MB`
                          : `${Math.max(1, Math.round(att.size / 1024))} KB`}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                      className="mr-1 rounded-full p-0.5 transition hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                      style={{ color: 'var(--text-muted)' }}
                      title="Remove attachment"
                      aria-label={`Remove ${displayFileName(att.filename)}`}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {inPane && <div className="shrink-0 px-3 pb-3 pt-1">{formatButtons}</div>}
          </div>

          {!aiUnconfigured && (
            <form
              onSubmit={handleAIDraftSubmit}
              className={`flex shrink-0 flex-wrap items-center gap-1.5 rounded-[20px] border py-1 pl-3.5 pr-1.5 transition focus-within:border-[var(--accent)] ${
                inPane ? 'mt-3' : 'mx-3 mb-3'
              }`}
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <Sparkles size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
              <input
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
                placeholder={
                  hasBodyText
                    ? 'Ask AI to revise…'
                    : 'Draft in your voice…'
                }
                aria-label="AI drafting instruction"
                className="quiet-focus h-7 min-w-[150px] flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
              />
              {(aiPrompt.trim() || aiLoading) && (
              <button
                type="submit"
                disabled={!aiPrompt.trim() || aiLoading}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-35"
                style={{ background: 'var(--accent-btn)' }}
              >
                {aiLoading ? <RefreshCw size={10} className="animate-spin" /> : null}
                {aiLoading ? 'Working…' : hasBodyText ? 'Revise' : 'Draft'}
              </button>
              )}

            {quickChips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                disabled={aiLoading}
                onClick={() => {
                  const currentText = readBodyText().trim()
                  const inst = currentText
                    ? `${chip.prompt}\n\nCurrent draft:\n${currentText}`
                    : chip.prompt
                  void runAIDraftInstruction(inst)
                }}
                className="h-7 shrink-0 rounded-full px-3 text-[12px] font-medium transition hover:brightness-95 disabled:opacity-40"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
              >
                {chip.label}
              </button>
            ))}
              {aiProviderLabel && (
                <span className="px-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {aiProviderLabel}
                </span>
              )}
            </form>
          )}
        </div>

        {showEmojiPicker && <EmojiPicker onSelect={insertEmoji} onClose={closeEmojiPickerAndFocusEditor} />}
        {showAvailability && (
          <ShareAvailabilityPopover
            inPane={inPane}
            accounts={accounts}
            activeAccount={activeAccount}
            activeAccountIds={activeAccountIds}
            workingHours={settings?.workingHours}
            subject={subject}
            recipients={mergeRecipients(toChips, toInput)}
            onInsert={handleInsertAvailability}
            onCopyText={(plainText, holdWasEnabled) => {
              void navigator.clipboard.writeText(plainText).then(
                () =>
                  showToast(
                    holdWasEnabled
                      ? 'Availability copied (no calendar holds created — click Insert & hold to place holds)'
                      : 'Availability copied',
                    undefined,
                    holdWasEnabled ? 4500 : 2500
                  ),
                () => showToast('Could not copy availability', undefined, 3000)
              )
            }}
            onClose={() => {
              setShowAvailability(false)
              editorRef.current?.focus()
            }}
          />
        )}

        {!inPane && (
          <div className="relative z-20 flex shrink-0 items-center gap-2 px-4 py-3">
            {formatButtons}
            <div className={pillGroup} style={pillGroupStyle}>
              {insertButtons}
            </div>
            <span className="min-w-0 flex-1" />
            {saveStatusText}
            {discardButton}
            {saveDraftButton}
            {sendButton}
          </div>
        )}

        {!expanded && !inPane && (
          <>
            <div
              onMouseDown={(e) => startResize('n', e)}
              className="absolute inset-x-3 top-0 z-20 h-1.5 cursor-ns-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('s', e)}
              className="absolute inset-x-3 bottom-0 z-20 h-1.5 cursor-ns-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('e', e)}
              className="absolute inset-y-3 right-0 z-20 w-1.5 cursor-ew-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('w', e)}
              className="absolute inset-y-3 left-0 z-20 w-1.5 cursor-ew-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('nw', e)}
              className="absolute left-0 top-0 z-30 h-3 w-3 cursor-nwse-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('ne', e)}
              className="absolute right-0 top-0 z-30 h-3 w-3 cursor-nesw-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('sw', e)}
              className="absolute bottom-0 left-0 z-30 h-3 w-3 cursor-nesw-resize"
              aria-hidden="true"
            />
            <div
              onMouseDown={(e) => startResize('se', e)}
              className="absolute bottom-0 right-0 z-30 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-0.5 opacity-45 transition-opacity hover:opacity-90"
              title="Drag to resize"
              aria-hidden="true"
            >
              <svg width="9" height="9" viewBox="0 0 9 9" fill="none">
                <path d="M8 1L1 8M8 4.5L4.5 8M8 7.5L7.5 8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
            </div>
          </>
        )}
      </div>
    </div>

      {isMinimized && (
        <div
          data-testid="composer-minimized-bar"
          role="region"
          aria-label={`Minimized draft: ${minimizedTitle}`}
          className={`fixed right-5 ${minimizedBottomClass} z-40 flex w-[320px] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-2xl border shadow-2xl`}
          style={{
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border-strong)',
            boxShadow: '0 14px 36px -8px rgba(0, 0, 0, 0.30), 0 4px 12px rgba(0, 0, 0, 0.14)'
          }}
        >
          <div className="flex items-center gap-2 px-3.5 py-2">
            <button
              type="button"
              onClick={handleRestore}
              className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-0.5 text-left transition hover:opacity-90"
              title={`Restore draft: ${minimizedTitle}`}
              aria-label={`Restore draft: ${minimizedTitle}`}
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: accColor }}
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div
                  className="truncate text-[13px] font-semibold leading-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {minimizedTitle}
                </div>
                <div
                  className="mt-0.5 truncate text-[11px] leading-tight"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {minimizedSubtitle}
                </div>
              </div>
            </button>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={handleRestore}
                className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
                title="Restore draft"
                aria-label="Restore draft"
              >
                <Maximize2 size={13} />
              </button>
              <button
                type="button"
                onClick={() => void handleSafeClose()}
                className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
                title={isLikelyDirty ? 'Save draft & close' : 'Close draft'}
                aria-label="Close minimized draft"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        </div>
      )}
      <ConfirmModal dialog={sendConfirm} onClose={() => setSendConfirm(null)} />
    </>
  )
}
