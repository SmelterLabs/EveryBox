import { configureRegion } from '../../../shared/region'
import { create } from 'zustand'
import { dismissSearchPill as dismissSearchPillQuery } from '../../../../packages/shared/src/search-parser'
import {
  computeCtrlToggleSelection,
  computeRangeSelection,
  pruneCheckedThreads,
  resolveNextThreadAfterRemoval,
  resolveOrderedThreadIds
} from '../utils/threadSelection'
import { GMAIL_TRASH_NOTE } from '../utils/gmailDelete'
import { spamNotice } from '../../../../packages/shared/src/sender-rules'
import { clearConfirmedAutosaveQuote } from '../utils/composerAutosave'
import { useAddAccountDraft } from './addAccountDraft'
import type { ConfirmDialogState } from '../components/ConfirmModal'
import type {
  Account,
  AccountSyncProgress,
  ActiveView,
  AppSettings,
  AppUpdateApplyResult,
  AppUpdateStatus,
  AppVersionInfo,
  AutopilotLogEntry,
  AutopilotRule,
  CalendarEvent,
  ComposerAttachment,
  CreateReminderPayload,
  DeletedThreadFolder,
  Folder,
  FolderCreateInput,
  FolderDeleteInput,
  FolderDeletePreview,
  FolderMoveInput,
  FolderMutationResult,
  FolderPrefsInput,
  FolderRenameInput,
  HabitSuggestion,
  ImplicitCalendarEvent,
  InboxCategory,
  MailboxId,
  ParsedSearchQuery,
  Reminder,
  RemoteMutationOutboxItem,
  ScheduledEmail,
  SendEmailPayload,
  SenderPreference,
  SenderProfile,
  Snippet,
  SubscriptionGroup,
  ThreadAIMeta,
  ThreadDetail,
  ThreadPreDraft,
  ThreadSummary,
  UpdateChannel,
  UpdateProgressEvent,
  VoiceProfile,
  Workspace
} from '../../../shared/types'

export type DataUpdateTopic =
  | 'all'
  | 'mail'
  | 'threads'
  | 'accounts'
  | 'folders'
  | 'counts'
  | 'calendar'
  | 'reminders'
  | 'predrafts'
  | 'autopilot'
  | 'habits'
  | 'profiles'
  | 'snippets'
  | 'workspaces'
  | 'settings'

export type DataUpdatePayload =
  | DataUpdateTopic
  | string
  | readonly string[]
  | {
      topics?: readonly string[]
      topic?: string
      slices?: readonly string[]
      scope?: string
    }
  | null
  | undefined

const DATA_UPDATE_TOPIC_ALIASES: Record<string, DataUpdateTopic> = {
  all: 'all',
  '*': 'all',
  full: 'all',
  mail: 'mail',
  messages: 'mail',
  sync: 'mail',
  'mail-sync': 'mail',
  threads: 'threads',
  thread: 'threads',
  accounts: 'accounts',
  account: 'accounts',
  'sync-status': 'accounts',
  folders: 'folders',
  folder: 'folders',
  counts: 'counts',
  count: 'counts',
  badges: 'counts',
  calendar: 'calendar',
  events: 'calendar',
  'calendar-sync': 'calendar',
  reminders: 'reminders',
  reminder: 'reminders',
  predrafts: 'predrafts',
  'pre-drafts': 'predrafts',
  pre_drafts: 'predrafts',
  'drafts-ai': 'predrafts',
  autopilot: 'autopilot',
  rules: 'autopilot',
  habits: 'habits',
  habit: 'habits',
  profiles: 'profiles',
  'sender-profiles': 'profiles',
  'voice-profiles': 'profiles',
  voice: 'profiles',
  snippets: 'snippets',
  snippet: 'snippets',
  workspaces: 'workspaces',
  workspace: 'workspaces',
  settings: 'settings',
  setting: 'settings'
}

export function normalizeDataUpdateTopics(payload?: DataUpdatePayload): Set<DataUpdateTopic> | 'all' {
  if (payload == null) return 'all'

  let rawTopics: string[] = []
  if (typeof payload === 'string') {
    rawTopics = [payload]
  } else if (Array.isArray(payload)) {
    rawTopics = payload.filter((item): item is string => typeof item === 'string')
  } else if (typeof payload === 'object') {
    const obj = payload as {
      topics?: readonly string[]
      topic?: string
      slices?: readonly string[]
      scope?: string
    }
    if (Array.isArray(obj.topics)) {
      rawTopics.push(...obj.topics.filter((item): item is string => typeof item === 'string'))
    }
    if (Array.isArray(obj.slices)) {
      rawTopics.push(...obj.slices.filter((item): item is string => typeof item === 'string'))
    }
    if (typeof obj.topic === 'string') rawTopics.push(obj.topic)
    if (typeof obj.scope === 'string') rawTopics.push(obj.scope)
  }

  if (rawTopics.length === 0) return 'all'

  const normalized = new Set<DataUpdateTopic>()
  for (const raw of rawTopics) {
    const key = raw.trim().toLowerCase()
    if (!key) continue
    const mapped = DATA_UPDATE_TOPIC_ALIASES[key]
    if (!mapped || mapped === 'all') return 'all'
    normalized.add(mapped)
  }

  return normalized.size > 0 ? normalized : 'all'
}

type DataUpdateTopicListener = (topics: Set<DataUpdateTopic> | 'all') => void
const dataUpdateTopicListeners = new Set<DataUpdateTopicListener>()

/** Lightweight topic notification channel for mounted thread widgets (avoids extra IPC listeners or spurious Zustand updates). */
export function subscribeDataUpdateTopics(listener: DataUpdateTopicListener): () => void {
  dataUpdateTopicListeners.add(listener)
  return () => {
    dataUpdateTopicListeners.delete(listener)
  }
}

export function notifyDataUpdateTopics(topics: Set<DataUpdateTopic> | 'all'): void {
  for (const listener of dataUpdateTopicListeners) {
    try {
      listener(topics)
    } catch {
      // isolate widget listener errors
    }
  }
}

export interface QuotedMessageContext {
  fromName: string
  fromEmail: string
  to: string
  cc?: string
  date: number
  subject: string
  bodyHtml: string
  bodyText: string
  isForward?: boolean
}

export interface ComposerState {
  open: boolean
  minimized?: boolean
  /** In its own floating window, even where the reading pane has room for it */
  popout?: boolean
  sessionId?: number
  mode: 'new' | 'reply' | 'replyAll' | 'forward'
  accountId: string
  to: string
  cc: string
  bcc: string
  subject: string
  body: string
  bodyHtml?: string
  replyToThreadId?: string
  replyToMessageId?: string
  draftThreadId?: string
  draftRemoteId?: string
  attachments?: ComposerAttachment[]
  quotedMessage?: QuotedMessageContext
  restoredQuotedHtml?: string
  restoredHoldBatches?: Array<{ id: string; count: number }>
}

export interface UndoItem {
  id: number
  label: string
  undo: () => Promise<void>
  expiresAt?: number
  selfToast?: boolean
}

interface AppState {
  settings: AppSettings | null
  accounts: Account[]
  workspaces: Workspace[]
  folders: Folder[]
  snippets: Snippet[]
  counts: Record<string, number>

  // Focus Toggles: empty array = ALL accounts; non-empty = only those accountIds
  activeAccountIds: string[]
  activeWorkspaceId: string | null

  // Navigation
  activeView: ActiveView
  activeMailbox: MailboxId
  activeCategory: InboxCategory
  activeFolderName: string | null

  // Persisted sidebar tree & folder UI state
  expandedAccountIds: Record<string, boolean>
  expandedFolderIds: Record<string, boolean>
  showHiddenFoldersByAccount: Record<string, boolean>
  moveToPopover: {
    open: boolean
    threadIds: string[]
    accountId?: string
    anchor?: { left: number; top: number }
  } | null
  recentMovedFolderIds: string[]

  // Mail state
  threads: ThreadSummary[]
  visibleThreadIds: string[]
  selectedThreadId: string | null
  selectedThread: ThreadDetail | null
  switchingMailbox: boolean
  inboxHomeRequested: boolean
  selectionIsAutoDefault: boolean
  lastSelectedThreadByAccount: Record<string, string>
  checkedThreadIds: string[]
  lastCheckedThreadId: string | null
  searchQuery: string
  parsedSearch: ParsedSearchQuery | null
  searchIncludeTrash: boolean
  searchScopeAccountId: string | null
  subscriptions: SubscriptionGroup[]
  subscriptionsLoading: boolean
  scheduledEmails: ScheduledEmail[]
  failedRemoteMutations: RemoteMutationOutboxItem[]

  // Calendar state
  todayEvents: CalendarEvent[]
  calendarEvents: CalendarEvent[]

  // Reminders, Pre-Drafts, Autopilot, Decision AI & Voice Profiles
  reminders: Reminder[]
  preDrafts: ThreadPreDraft[]
  threadAiMeta: Record<string, ThreadAIMeta>
  autopilotRules: AutopilotRule[]
  autopilotLogs: AutopilotLogEntry[]
  habitSuggestions: HabitSuggestion[]
  senderProfiles: SenderProfile[]
  activeHabitToast: HabitSuggestion | null
  voiceProfiles: VoiceProfile[]

  // UI Overlays
  sidebarVisible: boolean
  assistantOpen: boolean
  assistantDraftPrompt: string | null
  // Mail text that goes with assistantDraftPrompt, sent to the assistant as data, never as the question
  assistantDraftAskedAbout: { subject: string; text: string } | null
  autopilotDraftPrompt: string | null
  pendingSummarizeThreadId: string | null
  pendingDraftThreadId: string | null
  pendingCalendarDraft: {
    title?: string
    description?: string
    location?: string
    accountId?: string
    dateStr?: string
    startTime?: string
    endTime?: string
  } | null
  pendingCalendarEvent: { eventId: string; startAt: number } | null
  pendingDeletedCalendarEventIds: string[]
  commandPaletteOpen: boolean
  shortcutHelpOpen: boolean
  confirmDialog: ConfirmDialogState | null
  settingsOpen: boolean
  settingsInitialTab: 'accounts' | 'phone' | 'ai' | 'general' | 'themes' | 'shortcuts' | 'privacy' | 'snippets' | 'mcp' | 'updates'
  settingsInitialSection: 'add' | 'gmail' | 'microsoft' | 'imap' | 'outlook' | 'developer' | null
  settingsEditAccountId: string | null
  composer: ComposerState
  /** The reading pane is on screen, so a message is written there */
  readingPane: boolean
  /** Saved drafts on their way out, by draftSendKey: still within Undo, or handed to the mail server */
  draftSends: Record<string, 'waiting' | 'sending'>
  toast: {
    id: number
    message: string
    undo?: () => Promise<void>
    undoId?: number
    actionLabel?: string
    durationMs: number
  } | null
  undoStack: UndoItem[]
  isSyncing: boolean
  accountSyncProgress: Record<string, AccountSyncProgress>
  appVersion: string
  versionInfo: AppVersionInfo | null
  updateStatus: AppUpdateStatus | null
  updateProgress: UpdateProgressEvent | null
  updateDialogOpen: boolean
  checkingForUpdates: boolean
  applyingUpdate: boolean

  // Actions
  bootstrap: () => Promise<void>
  refreshAll: () => Promise<void>
  refreshActiveScope: (opts?: { includeCounts?: boolean }) => Promise<void>
  refreshTopics: (payload?: DataUpdatePayload) => Promise<void>
  refreshThreads: (opts?: { passive?: boolean }) => Promise<void>
  refreshTodayEvents: () => Promise<void>
  applySyncProgress: (progress: AccountSyncProgress) => void
  selectThread: (
    threadId: string | null,
    /** keepComposer: the app chose this email, so a message being written over the reading pane stays */
    opts?: { keepComposer?: boolean; markRead?: boolean; keepHome?: boolean; autoDefault?: boolean }
  ) => Promise<void>
  setVisibleThreadIds: (ids: string[]) => void
  setActiveView: (view: ActiveView) => void
  setActiveMailbox: (mailbox: MailboxId) => Promise<void>
  setActiveCategory: (cat: InboxCategory) => Promise<void>
  setActiveFolder: (folderName: string | null) => Promise<void>

  // Account Focus Toggles
  selectAllAccounts: () => Promise<void>
  soloAccount: (accountId: string) => Promise<void>
  selectAccountMailbox: (accountId: string, mailbox: MailboxId, folderName?: string | null) => Promise<void>
  toggleAccountFilter: (accountId: string) => Promise<void>
  selectWorkspace: (ws: Workspace) => Promise<void>

  // Search
  runSearch: (query: string, opts?: { immediate?: boolean }) => Promise<void>
  clearSearch: () => Promise<void>
  dismissSearchPill: (pill: { key: string; value?: string; rawText?: string }) => Promise<void>
  setSearchIncludeTrash: (include: boolean) => Promise<void>
  setSearchScopeAccountId: (accountId: string | null) => Promise<void>

  // Multi-select
  toggleCheckThread: (threadId: string) => void
  ctrlToggleCheckThread: (threadId: string, orderedIds?: string[]) => void
  checkThreadRange: (targetId: string, orderedIds: string[]) => void
  setCheckedThreads: (threadIds: string[]) => void
  clearCheckedThreads: () => void

  // Mutations with Undo
  archiveThreads: (threadIds: string[], opts?: { isPopout?: boolean }) => Promise<void>
  /** `message` replaces the usual notice, which carries Undo */
  trashThreads: (threadIds: string[], message?: string) => Promise<void>
  deleteThreadsPermanently: (threadIds: string[]) => Promise<void>
  /** Pop-out window only: deletes the open conversation, then closes the window */
  deletePopoutThread: (opts?: { permanent?: boolean }) => Promise<void>
  /** Main window: Undo for a conversation deleted from a pop-out that has closed */
  showPopoutDeletedToast: (deleted: DeletedThreadFolder) => void
  moveThreadsToFolder: (
    threadIds: string[],
    role: Folder['role'],
    folderName?: string,
    targetFolderId?: string,
    /** The move says something about the sender too; use `markSpam` */
    opts?: { spam: boolean; isPopout?: boolean }
  ) => Promise<void>
  /** Files mail in Junk, or back in the Inbox, and does the same with the sender's later mail */
  markSpam: (threadIds: string[], spam: boolean, opts?: { isPopout?: boolean }) => Promise<void>
  moveThreadsToAccount: (
    threadIds: string[],
    targetAccountId: string,
    role: Folder['role'],
    folderName?: string,
    targetFolderId?: string
  ) => Promise<void>
  snoozeThreads: (threadIds: string[], untilMs: number, label: string) => Promise<void>

  // Sidebar tree expand state & Move-To popover
  toggleAccountExpanded: (accountId: string) => void
  setAccountExpanded: (accountId: string, expanded: boolean) => void
  toggleFolderExpanded: (folderId: string) => void
  setFolderExpanded: (folderId: string, expanded: boolean) => void
  toggleShowHiddenFolders: (accountId: string) => void
  openMoveToPopover: (
    threadIds: string[],
    accountId?: string,
    anchor?: { left: number; top: number }
  ) => void
  closeMoveToPopover: () => void

  // Folder CRUD & Preferences
  createFolder: (input: FolderCreateInput) => Promise<FolderMutationResult>
  renameFolder: (input: FolderRenameInput) => Promise<FolderMutationResult>
  moveFolder: (input: FolderMoveInput) => Promise<FolderMutationResult>
  reorderFolders: (accountId: string, orderedFolderIds: string[]) => Promise<{ ok: boolean }>
  deleteFolder: (input: FolderDeleteInput) => Promise<FolderMutationResult>
  getFolderDeletePreview: (folderId: string) => Promise<FolderDeletePreview | null>
  updateFolderPrefs: (input: FolderPrefsInput) => Promise<FolderMutationResult>
  syncSingleFolder: (accountId: string, folderPath: string) => Promise<{ ok: boolean; synced: number }>
  toggleStarThread: (threadId: string, current: boolean) => Promise<void>
  toggleReadThread: (threadId: string, current: boolean) => Promise<void>
  setStarredThreads: (threadIds: string[], isStarred: boolean) => Promise<void>
  setReadThreads: (threadIds: string[], isRead: boolean) => Promise<void>
  markFolderRead: (opts: {
    mailbox: MailboxId
    accountIds?: string[]
    folderName?: string
    label: string
  }) => Promise<void>

  // Decision AI & Thread Triage
  loadThreadAiMetaBatch: (threadIds: string[]) => Promise<void>
  reclassifyThread: (threadId: string) => Promise<ThreadAIMeta | null>
  dismissPreDraft: (threadId: string) => Promise<void>
  createCalendarEventFromImplicit: (
    accountId: string,
    event: ImplicitCalendarEvent,
    threadId: string
  ) => Promise<{ ok: boolean; id?: string; error?: string }>

  // Habit Learning & Autopilot Undo
  refreshHabits: () => Promise<void>
  acceptHabitSuggestion: (id: string) => Promise<void>
  dismissHabitSuggestion: (id: string) => Promise<void>
  setSenderPreference: (senderEmail: string, preference: SenderPreference) => Promise<void>
  undoAutopilotLog: (logId: string, pauseRule?: boolean) => Promise<void>
  setActiveHabitToast: (suggestion: HabitSuggestion | null) => void

  // Overlays
  setSidebarVisible: (v: boolean) => void
  setAssistantOpen: (v: boolean) => void
  toggleAssistant: () => void
  askAssistantPrompt: (prompt: string, askedAbout?: { subject: string; text: string }) => void
  clearAssistantDraftPrompt: () => void
  openAutopilotWithPrompt: (prompt: string) => void
  clearAutopilotDraftPrompt: () => void
  requestSummarizeThread: (threadId: string) => Promise<void>
  clearPendingSummarize: () => void
  requestDraftReply: (threadId: string) => Promise<void>
  clearPendingDraft: () => void
  createReminder: (payload: CreateReminderPayload) => Promise<void>
  completeReminder: (id: string) => Promise<void>
  deleteReminder: (id: string) => Promise<void>
  cancelScheduledEmail: (id: string, opts?: { openInComposer?: boolean }) => Promise<void>
  setDefaultSendingAccount: (accountId: string | null) => Promise<void>
  openCalendarCreate: (draft?: AppState['pendingCalendarDraft']) => void
  clearCalendarDraft: () => void
  openCalendarEvent: (eventId: string, startAt: number) => void
  clearPendingCalendarEvent: () => void
  queueCalendarEventDelete: (opts: {
    eventIds: string[]
    label: string
    /** Leaves the other dates of a CalDAV series */
    onlyThisDate?: boolean
    delayMs?: number
    onCommitted?: () => Promise<void> | void
  }) => void
  flushPendingCalendarDeletes: () => Promise<void>
  setCommandPaletteOpen: (v: boolean) => void
  setShortcutHelpOpen: (v: boolean) => void
  openConfirm: (dialog: ConfirmDialogState) => void
  closeConfirm: () => void
  openSettings: (
    tab?: AppState['settingsInitialTab'],
    section?: AppState['settingsInitialSection'],
    editAccountId?: string | null
  ) => void
  closeSettings: () => void
  openComposer: (partial?: Partial<ComposerState>) => void
  minimizeComposer: () => void
  setComposerPopout: (popout: boolean) => void
  restoreComposer: () => void
  closeComposer: () => void
  showToast: (
    message: string,
    undo?: () => Promise<void>,
    durationMs?: number,
    opts?: { expiresAt?: number; selfToast?: boolean; actionLabel?: string }
  ) => number
  clearToast: () => void
  pushUndo: (item: Omit<UndoItem, 'id'>) => number
  removeUndo: (id: number) => void
  performUndo: () => Promise<boolean>
  queueSendWithUndo: (
    payload: SendEmailPayload,
    /** What the composer reopens with when the send is undone or fails; null for a saved draft, which stays in Drafts */
    draftRestore: Partial<ComposerState> | null,
    delaySeconds: number,
    autosaveKey?: string
  ) => void
  cancelDraftSend: (key: string) => void
  flushPendingUndoSends: () => Promise<void>
  scheduleDeferredHoldRelease: (batchIds: string[], delayMs?: number) => () => void
  flushPendingHoldReleases: () => Promise<void>
  retryFailedRemoteMutation: (id?: string) => Promise<void>
  dismissFailedRemoteMutation: (id?: string) => Promise<void>
  triggerSync: () => Promise<void>
  saveSettings: (s: AppSettings) => Promise<boolean | void>
  checkForUpdates: (opts?: {
    silent?: boolean
    channel?: UpdateChannel
    force?: boolean
  }) => Promise<AppUpdateStatus | null>
  setUpdateStatus: (status: AppUpdateStatus | null) => void
  setUpdateProgress: (progress: UpdateProgressEvent | null) => void
  openUpdateDialog: () => void
  closeUpdateDialog: () => void
  applyUpdate: (opts?: { channel?: UpdateChannel }) => Promise<AppUpdateApplyResult | null>
}

let toastTimer: number | null = null
let refreshAllInFlight: Promise<void> | null = null
let refreshAllPending = false
let refreshTopicsInFlight: Promise<void> | null = null
let refreshTopicsPending: Set<DataUpdateTopic> | 'all' | null = null
let mailboxSwitchSeq = 0
let folderSyncSeq = 0
let countsReconcileTimer: ReturnType<typeof setTimeout> | null = null
const pendingRemovedThreadIds = new Set<string>()

const SEARCH_DEBOUNCE_MS = 150
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let searchDebounceResolve: (() => void) | null = null
let searchRequestSeq = 0

export function areValuesDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  const aIsArray = Array.isArray(a)
  const bIsArray = Array.isArray(b)
  if (aIsArray !== bIsArray) return false
  if (aIsArray && bIsArray) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!areValuesDeepEqual(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false
    if (!areValuesDeepEqual(objA[k], objB[k])) return false
  }
  return true
}

/**
 * Preserves the previous reference when `next` is deeply equal to `prev`,
 * avoiding unnecessary Zustand subscriber notifications and full-tree re-renders
 * when background sync IPC snapshots contain unchanged data.
 */
export function preserveRefIfEqual<T>(prev: T, next: T): T {
  return areValuesDeepEqual(prev, next) ? prev : next
}

function buildChangedPatch(
  state: AppState,
  candidates: Partial<AppState>
): Partial<AppState> | null {
  let changed = false
  const out: Partial<AppState> = {}
  const recordOut = out as Record<string, unknown>
  const stateRecord = state as unknown as Record<string, unknown>
  for (const key of Object.keys(candidates)) {
    const nextVal = (candidates as Record<string, unknown>)[key]
    if (nextVal === undefined) continue
    const prevVal = stateRecord[key]
    const resolved = preserveRefIfEqual(prevVal, nextVal)
    if (!Object.is(resolved, prevVal)) {
      recordOut[key] = resolved
      changed = true
    }
  }
  return changed ? out : null
}

function adjustCount(counts: Record<string, number>, key: string, delta: number): void {
  if (delta === 0) return
  if (typeof counts[key] !== 'number' && delta < 0) return
  counts[key] = Math.max(0, (counts[key] || 0) + delta)
}

function findMatchingFolderIndex(
  folders: Folder[],
  accountId: string,
  role: Folder['role'],
  folderName?: string
): number {
  if (role === 'custom') {
    const lower = (folderName || '').trim().toLowerCase()
    if (!lower) return -1
    return folders.findIndex(
      (f) =>
        f.accountId === accountId &&
        f.role === 'custom' &&
        ((f.path || '').toLowerCase() === lower || (f.name || '').toLowerCase() === lower)
    )
  }
  return folders.findIndex((f) => f.accountId === accountId && f.role === role)
}

function applyOptimisticReadDelta(
  state: Pick<AppState, 'threads' | 'selectedThread' | 'counts' | 'accounts' | 'folders'>,
  threadIds: string[],
  isRead: boolean
): {
  threads: ThreadSummary[]
  selectedThread: ThreadDetail | null
  counts: Record<string, number>
  accounts: Account[]
  folders: Folder[]
  missingAnyThread: boolean
  touchedCustomFolder: boolean
} {
  const idSet = new Set(threadIds)
  const byId = new Map<string, ThreadSummary | ThreadDetail>()
  for (const t of state.threads) {
    if (idSet.has(t.id)) byId.set(t.id, t)
  }
  if (state.selectedThread && idSet.has(state.selectedThread.id) && !byId.has(state.selectedThread.id)) {
    byId.set(state.selectedThread.id, state.selectedThread)
  }

  const nextCounts = { ...state.counts }
  const accountUnreadDelta = new Map<string, number>()
  const folderUnreadDelta = new Map<number, number>()
  let countsChanged = false
  let missingAnyThread = false
  let touchedCustomFolder = false
  const now = Date.now()

  for (const id of idSet) {
    const t = byId.get(id)
    if (!t) {
      missingAnyThread = true
      continue
    }
    if (t.isRead === isRead) continue
    const delta = isRead ? -1 : 1
    countsChanged = true
    const isSnoozed = Boolean(t.snoozedUntil && t.snoozedUntil > now)
    if (t.folderRole === 'inbox' && !isSnoozed) {
      adjustCount(nextCounts, 'inbox', delta)
      if (t.category === 'people') adjustCount(nextCounts, 'people', delta)
      if (t.category === 'updates') adjustCount(nextCounts, 'updates', delta)
      accountUnreadDelta.set(t.accountId, (accountUnreadDelta.get(t.accountId) || 0) + delta)
    } else if (t.folderRole === 'archive') {
      adjustCount(nextCounts, 'archiveUnread', delta)
    } else if (t.folderRole === 'junk') {
      adjustCount(nextCounts, 'junkUnread', delta)
    } else if (t.folderRole === 'trash') {
      adjustCount(nextCounts, 'trashUnread', delta)
    } else if (t.folderRole === 'custom') {
      touchedCustomFolder = true
    }
    const folderIdx = findMatchingFolderIndex(state.folders, t.accountId, t.folderRole, t.folderName)
    if (folderIdx >= 0) {
      folderUnreadDelta.set(folderIdx, (folderUnreadDelta.get(folderIdx) || 0) + delta)
    }
    if (t.isStarred && t.folderRole !== 'trash' && t.folderRole !== 'junk') {
      adjustCount(nextCounts, 'starredUnread', delta)
    }
    if (isSnoozed) {
      adjustCount(nextCounts, 'snoozedUnread', delta)
    }
    if (t.waitingSince && t.folderRole !== 'drafts' && t.folderRole !== 'trash' && t.folderRole !== 'junk') {
      adjustCount(nextCounts, 'waitingUnread', delta)
    }
  }

  let threadsChanged = false
  const nextThreads = state.threads.map((t) => {
    if (!idSet.has(t.id) || t.isRead === isRead) return t
    threadsChanged = true
    return { ...t, isRead }
  })

  const sel = state.selectedThread
  const nextSelected =
    sel && idSet.has(sel.id) && sel.isRead !== isRead
      ? {
          ...sel,
          isRead,
          messages: sel.messages.map((m) => (m.isRead === isRead ? m : { ...m, isRead }))
        }
      : sel

  let accountsChanged = false
  const nextAccounts =
    accountUnreadDelta.size > 0
      ? state.accounts.map((acc) => {
          const d = accountUnreadDelta.get(acc.id)
          if (!d) return acc
          accountsChanged = true
          return { ...acc, unreadCount: Math.max(0, (acc.unreadCount || 0) + d) }
        })
      : state.accounts

  let foldersChanged = false
  const nextFolders =
    folderUnreadDelta.size > 0
      ? state.folders.map((f, idx) => {
          const d = folderUnreadDelta.get(idx)
          if (!d) return f
          foldersChanged = true
          return { ...f, unreadCount: Math.max(0, (f.unreadCount || 0) + d) }
        })
      : state.folders

  return {
    threads: threadsChanged ? nextThreads : state.threads,
    selectedThread: nextSelected,
    counts: countsChanged ? nextCounts : state.counts,
    accounts: accountsChanged ? nextAccounts : state.accounts,
    folders: foldersChanged ? nextFolders : state.folders,
    missingAnyThread,
    touchedCustomFolder
  }
}

function applyOptimisticStarDelta(
  state: Pick<AppState, 'threads' | 'selectedThread' | 'counts' | 'activeMailbox' | 'visibleThreadIds'>,
  threadIds: string[],
  isStarred: boolean
): {
  threads: ThreadSummary[]
  visibleThreadIds: string[]
  selectedThread: ThreadDetail | null
  counts: Record<string, number>
  missingAnyThread: boolean
} {
  const idSet = new Set(threadIds)
  const byId = new Map<string, ThreadSummary | ThreadDetail>()
  for (const t of state.threads) {
    if (idSet.has(t.id)) byId.set(t.id, t)
  }
  if (state.selectedThread && idSet.has(state.selectedThread.id) && !byId.has(state.selectedThread.id)) {
    byId.set(state.selectedThread.id, state.selectedThread)
  }

  const nextCounts = { ...state.counts }
  let countsChanged = false
  let missingAnyThread = false

  for (const id of idSet) {
    const t = byId.get(id)
    if (!t) {
      missingAnyThread = true
      continue
    }
    if (t.isStarred === isStarred) continue
    const delta = isStarred ? 1 : -1
    if (t.folderRole !== 'trash' && t.folderRole !== 'junk') {
      countsChanged = true
      adjustCount(nextCounts, 'starred', delta)
      if (!t.isRead) adjustCount(nextCounts, 'starredUnread', delta)
    }
  }

  const removeFromStarredView = state.activeMailbox === 'starred' && !isStarred
  let threadsChanged = false
  const nextThreads = removeFromStarredView
    ? state.threads.filter((t) => {
        if (idSet.has(t.id)) {
          threadsChanged = true
          return false
        }
        return true
      })
    : state.threads.map((t) => {
        if (!idSet.has(t.id) || t.isStarred === isStarred) return t
        threadsChanged = true
        return { ...t, isStarred }
      })

  const nextVisible =
    removeFromStarredView && threadsChanged
      ? state.visibleThreadIds.filter((id) => !idSet.has(id))
      : state.visibleThreadIds

  const sel = state.selectedThread
  const nextSelected =
    sel && idSet.has(sel.id) && sel.isStarred !== isStarred ? { ...sel, isStarred } : sel

  return {
    threads: threadsChanged ? nextThreads : state.threads,
    visibleThreadIds: nextVisible,
    selectedThread: nextSelected,
    counts: countsChanged ? nextCounts : state.counts,
    missingAnyThread
  }
}

function applyOptimisticMoveCountsDelta(
  state: Pick<AppState, 'threads' | 'selectedThread' | 'counts' | 'accounts' | 'folders'>,
  threadIds: string[],
  targetRole: Folder['role'],
  targetFolderName?: string
): {
  counts: Record<string, number>
  accounts: Account[]
  folders: Folder[]
  missingAnyThread: boolean
  touchedCustomFolder: boolean
} {
  const idSet = new Set(threadIds)
  const byId = new Map<string, ThreadSummary | ThreadDetail>()
  for (const t of state.threads) {
    if (idSet.has(t.id)) byId.set(t.id, t)
  }
  if (state.selectedThread && idSet.has(state.selectedThread.id) && !byId.has(state.selectedThread.id)) {
    byId.set(state.selectedThread.id, state.selectedThread)
  }

  const nextCounts = { ...state.counts }
  const accountTotalDelta = new Map<string, number>()
  const accountUnreadDelta = new Map<string, number>()
  const folderTotalDelta = new Map<number, number>()
  const folderUnreadDelta = new Map<number, number>()
  let countsChanged = false
  let missingAnyThread = false
  let touchedCustomFolder = false
  const now = Date.now()

  for (const id of idSet) {
    const t = byId.get(id)
    if (!t) {
      missingAnyThread = true
      continue
    }
    const prevRole = t.folderRole
    const prevFolderName = t.folderName
    const sameFolder =
      prevRole === targetRole &&
      (targetRole !== 'custom' ||
        (prevFolderName || '').trim().toLowerCase() === (targetFolderName || '').trim().toLowerCase())
    if (sameFolder) continue
    countsChanged = true
    if (prevRole === 'custom' || targetRole === 'custom') {
      touchedCustomFolder = true
    }
    const isUnread = !t.isRead
    const isSnoozed = Boolean(t.snoozedUntil && t.snoozedUntil > now)

    const srcFolderIdx = findMatchingFolderIndex(state.folders, t.accountId, prevRole, prevFolderName)
    if (srcFolderIdx >= 0) {
      folderTotalDelta.set(srcFolderIdx, (folderTotalDelta.get(srcFolderIdx) || 0) - 1)
      if (isUnread) {
        folderUnreadDelta.set(srcFolderIdx, (folderUnreadDelta.get(srcFolderIdx) || 0) - 1)
      }
    }
    const dstFolderIdx = findMatchingFolderIndex(state.folders, t.accountId, targetRole, targetFolderName)
    if (dstFolderIdx >= 0) {
      folderTotalDelta.set(dstFolderIdx, (folderTotalDelta.get(dstFolderIdx) || 0) + 1)
      if (isUnread) {
        folderUnreadDelta.set(dstFolderIdx, (folderUnreadDelta.get(dstFolderIdx) || 0) + 1)
      }
    }

    // Subtract from source bucket
    if (prevRole === 'inbox' && !isSnoozed) {
      adjustCount(nextCounts, 'inboxTotal', -1)
      accountTotalDelta.set(t.accountId, (accountTotalDelta.get(t.accountId) || 0) - 1)
      if (isUnread) {
        adjustCount(nextCounts, 'inbox', -1)
        if (t.category === 'people') adjustCount(nextCounts, 'people', -1)
        if (t.category === 'updates') adjustCount(nextCounts, 'updates', -1)
        accountUnreadDelta.set(t.accountId, (accountUnreadDelta.get(t.accountId) || 0) - 1)
      }
    } else if (prevRole === 'archive') {
      adjustCount(nextCounts, 'archive', -1)
      if (isUnread) adjustCount(nextCounts, 'archiveUnread', -1)
    } else if (prevRole === 'junk') {
      adjustCount(nextCounts, 'junk', -1)
      if (isUnread) adjustCount(nextCounts, 'junkUnread', -1)
    } else if (prevRole === 'trash') {
      adjustCount(nextCounts, 'trash', -1)
      if (isUnread) adjustCount(nextCounts, 'trashUnread', -1)
    }

    // Add to destination bucket
    if (targetRole === 'inbox') {
      adjustCount(nextCounts, 'inboxTotal', 1)
      accountTotalDelta.set(t.accountId, (accountTotalDelta.get(t.accountId) || 0) + 1)
      if (isUnread) {
        adjustCount(nextCounts, 'inbox', 1)
        if (t.category === 'people') adjustCount(nextCounts, 'people', 1)
        if (t.category === 'updates') adjustCount(nextCounts, 'updates', 1)
        accountUnreadDelta.set(t.accountId, (accountUnreadDelta.get(t.accountId) || 0) + 1)
      }
    } else if (targetRole === 'archive') {
      adjustCount(nextCounts, 'archive', 1)
      if (isUnread) adjustCount(nextCounts, 'archiveUnread', 1)
    } else if (targetRole === 'junk') {
      adjustCount(nextCounts, 'junk', 1)
      if (isUnread) adjustCount(nextCounts, 'junkUnread', 1)
    } else if (targetRole === 'trash') {
      adjustCount(nextCounts, 'trash', 1)
      if (isUnread) adjustCount(nextCounts, 'trashUnread', 1)
    }

    // Starred excludes trash and junk
    if (t.isStarred) {
      const wasExcluded = prevRole === 'trash' || prevRole === 'junk'
      const nowExcluded = targetRole === 'trash' || targetRole === 'junk'
      if (!wasExcluded && nowExcluded) {
        adjustCount(nextCounts, 'starred', -1)
        if (isUnread) adjustCount(nextCounts, 'starredUnread', -1)
      } else if (wasExcluded && !nowExcluded) {
        adjustCount(nextCounts, 'starred', 1)
        if (isUnread) adjustCount(nextCounts, 'starredUnread', 1)
      }
    }
  }

  let accountsChanged = false
  const nextAccounts =
    accountTotalDelta.size > 0 || accountUnreadDelta.size > 0
      ? state.accounts.map((acc) => {
          const td = accountTotalDelta.get(acc.id) || 0
          const ud = accountUnreadDelta.get(acc.id) || 0
          if (!td && !ud) return acc
          accountsChanged = true
          return {
            ...acc,
            totalCount: Math.max(0, (acc.totalCount || 0) + td),
            unreadCount: Math.max(0, (acc.unreadCount || 0) + ud)
          }
        })
      : state.accounts

  let foldersChanged = false
  const nextFolders =
    folderTotalDelta.size > 0 || folderUnreadDelta.size > 0
      ? state.folders.map((f, idx) => {
          const td = folderTotalDelta.get(idx) || 0
          const ud = folderUnreadDelta.get(idx) || 0
          if (!td && !ud) return f
          foldersChanged = true
          return {
            ...f,
            totalCount: Math.max(0, (f.totalCount || 0) + td),
            unreadCount: Math.max(0, (f.unreadCount || 0) + ud)
          }
        })
      : state.folders

  return {
    counts: countsChanged ? nextCounts : state.counts,
    accounts: accountsChanged ? nextAccounts : state.accounts,
    folders: foldersChanged ? nextFolders : state.folders,
    missingAnyThread,
    touchedCustomFolder
  }
}

export const THREAD_AI_META_MAX_ENTRIES = 2000
const threadAiMetaOrderMap = new WeakMap<Record<string, ThreadAIMeta>, string[]>()

/**
 * Merge incoming `ThreadAIMeta` entries into the renderer cache with a bounded
 * LRU/FIFO cap so long sessions never suffer unbounded memory growth or O(K^2)
 * object spreads. Evicted thread IDs transparently re-fetch via
 * `loadThreadAiMetaBatch` / `getThreadAiMeta` when revisited.
 */
export function mergeThreadAiMeta(
  current: Record<string, ThreadAIMeta>,
  incoming: Record<string, ThreadAIMeta>,
  maxEntries = THREAD_AI_META_MAX_ENTRIES
): Record<string, ThreadAIMeta> {
  const incomingKeys = Object.keys(incoming)
  if (incomingKeys.length === 0) return current
  const cap = Math.max(1, Math.floor(maxEntries))

  const prevOrder = threadAiMetaOrderMap.get(current) ?? Object.keys(current)
  const incomingKeySet = new Set(incomingKeys)

  const combinedOrder: string[] = []
  for (const key of prevOrder) {
    if (!incomingKeySet.has(key) && Object.prototype.hasOwnProperty.call(current, key)) {
      combinedOrder.push(key)
    }
  }
  for (const key of incomingKeys) {
    combinedOrder.push(key)
  }

  const overflow = combinedOrder.length - cap
  const nextOrder = overflow > 0 ? combinedOrder.slice(overflow) : combinedOrder

  if (
    overflow <= 0 &&
    incomingKeys.every(
      (k) => Object.prototype.hasOwnProperty.call(current, k) && areValuesDeepEqual(current[k], incoming[k])
    )
  ) {
    threadAiMetaOrderMap.set(current, nextOrder)
    return current
  }

  let next: Record<string, ThreadAIMeta>
  if (overflow <= 0) {
    next = { ...current, ...incoming }
  } else {
    next = {}
    for (const key of nextOrder) {
      next[key] = incomingKeySet.has(key) ? incoming[key] : current[key]
    }
  }

  threadAiMetaOrderMap.set(next, nextOrder)
  return next
}

let pendingReconcileAccounts = false
let pendingReconcileFolders = false

function cancelCountsReconcile(): void {
  if (countsReconcileTimer !== null) {
    clearTimeout(countsReconcileTimer)
    countsReconcileTimer = null
  }
  pendingReconcileAccounts = false
  pendingReconcileFolders = false
}

async function refreshAccountsAndFolders(): Promise<void> {
  if (typeof window === 'undefined' || !window.glassmail) return
  const [accounts, folders] = await Promise.all([
    window.glassmail.listAccounts ? window.glassmail.listAccounts().catch(() => null) : Promise.resolve(null),
    window.glassmail.listFolders ? window.glassmail.listFolders().catch(() => null) : Promise.resolve(null)
  ])
  useAppStore.setState((s) => {
    const patch: Partial<AppState> = {}
    let changed = false
    if (Array.isArray(accounts)) {
      const nextAccounts = preserveRefIfEqual(s.accounts, accounts)
      if (nextAccounts !== s.accounts) {
        patch.accounts = nextAccounts
        changed = true
      }
    }
    if (Array.isArray(folders)) {
      const nextFolders = preserveRefIfEqual(s.folders, folders)
      if (nextFolders !== s.folders) {
        patch.folders = nextFolders
        changed = true
      }
    }
    return changed ? patch : s
  })
}

function scheduleCountsReconcile(
  delayMs = 450,
  opts?: { includeAccounts?: boolean; includeFolders?: boolean }
): void {
  if (opts?.includeAccounts) pendingReconcileAccounts = true
  if (opts?.includeFolders) pendingReconcileFolders = true
  if (countsReconcileTimer !== null) {
    clearTimeout(countsReconcileTimer)
  }
  countsReconcileTimer = setTimeout(() => {
    countsReconcileTimer = null
    const wantAccounts = pendingReconcileAccounts
    const wantFolders = pendingReconcileFolders
    pendingReconcileAccounts = false
    pendingReconcileFolders = false
    if (typeof window === 'undefined' || !window.glassmail?.getMailboxCounts) return
    const { activeAccountIds } = useAppStore.getState()
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    void Promise.all([
      window.glassmail.getMailboxCounts(filterIds).catch(() => null),
      wantAccounts && window.glassmail.listAccounts
        ? window.glassmail.listAccounts().catch(() => null)
        : Promise.resolve(null),
      wantFolders && window.glassmail.listFolders
        ? window.glassmail.listFolders().catch(() => null)
        : Promise.resolve(null)
    ]).then(([counts, accounts, folders]) => {
      useAppStore.setState((s) => {
        const patch: Partial<AppState> = {}
        let changed = false
        if (counts) {
          const nextCounts = preserveRefIfEqual(s.counts, counts)
          if (nextCounts !== s.counts) {
            patch.counts = nextCounts
            changed = true
          }
        }
        if (Array.isArray(accounts)) {
          const nextAccounts = preserveRefIfEqual(s.accounts, accounts)
          if (nextAccounts !== s.accounts) {
            patch.accounts = nextAccounts
            changed = true
          }
        }
        if (Array.isArray(folders)) {
          const nextFolders = preserveRefIfEqual(s.folders, folders)
          if (nextFolders !== s.folders) {
            patch.folders = nextFolders
            changed = true
          }
        }
        return changed ? patch : s
      })
    })
  }, delayMs)
}

function triggerBackgroundFolderSync(folderName: string, accountIds?: string[]): void {
  if (!folderName || !window.glassmail?.syncFolder) return
  const seq = ++folderSyncSeq
  useAppStore.setState({ isSyncing: true })
  void window.glassmail
    .syncFolder(folderName, accountIds)
    .catch(() => undefined)
    .finally(() => {
      if (seq === folderSyncSeq) {
        useAppStore.setState({ isSyncing: false })
      }
    })
}

function cancelPendingSearchDebounce(): void {
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
  if (searchDebounceResolve) {
    const resolve = searchDebounceResolve
    searchDebounceResolve = null
    resolve()
  }
}

interface ThreadFolderSnapshot {
  id: string
  accountId?: string
  folderRole: Folder['role']
  folderName?: string
  subject?: string
  lastMessageAt?: number
}

function defaultFolderNameForRole(role: Folder['role']): string {
  switch (role) {
    case 'inbox':
      return 'Inbox'
    case 'sent':
      return 'Sent'
    case 'drafts':
      return 'Drafts'
    case 'archive':
      return 'Archive'
    case 'junk':
      return 'Junk'
    case 'trash':
      return 'Trash'
    default:
      return 'Inbox'
  }
}

function captureThreadFolders(
  threadIds: string[],
  threads: ThreadSummary[],
  selectedThread: ThreadDetail | null,
  activeMailbox: MailboxId,
  activeFolderName: string | null
): ThreadFolderSnapshot[] {
  const byId = new Map<string, ThreadSummary | ThreadDetail>()
  for (const t of threads) byId.set(t.id, t)
  if (selectedThread && !byId.has(selectedThread.id)) {
    byId.set(selectedThread.id, selectedThread)
  }
  const fallbackRole: Folder['role'] = activeFolderName
    ? 'custom'
    : activeMailbox === 'archive' ||
        activeMailbox === 'trash' ||
        activeMailbox === 'junk' ||
        activeMailbox === 'sent' ||
        activeMailbox === 'drafts'
      ? activeMailbox
      : 'inbox'
  const fallbackName = activeFolderName || defaultFolderNameForRole(fallbackRole)
  return threadIds.map((id) => {
    const t = byId.get(id)
    const folderRole: Folder['role'] = t?.folderRole || fallbackRole
    const folderName =
      t?.folderName || (folderRole === 'custom' ? fallbackName : defaultFolderNameForRole(folderRole))
    return {
      id,
      accountId: t?.accountId,
      folderRole,
      folderName,
      subject: t?.subject,
      lastMessageAt: t?.lastMessageAt
    }
  })
}

async function restoreThreadFolders(snapshots: DeletedThreadFolder[]): Promise<void> {
  const groups = new Map<string, { role: Folder['role']; folderName?: string; ids: string[] }>()
  for (const snap of snapshots) {
    const key = `${snap.folderRole}\0${snap.folderName ?? ''}`
    let group = groups.get(key)
    if (!group) {
      group = { role: snap.folderRole, folderName: snap.folderName, ids: [] }
      groups.set(key, group)
    }
    group.ids.push(snap.id)
  }
  for (const group of groups.values()) {
    await window.glassmail.moveThreads(group.ids, group.role, group.folderName, true)
  }
}

export function resolveDefaultSendingAccountId(opts: {
  explicitAccountId?: string
  activeAccountIds: string[]
  activeWorkspaceId: string | null
  workspaces: Workspace[]
  accounts: Account[]
  defaultSendingAccountId?: string
}): string {
  const { explicitAccountId, activeAccountIds, activeWorkspaceId, workspaces, accounts, defaultSendingAccountId } =
    opts
  if (explicitAccountId) return explicitAccountId
  const hasAccount = (id?: string | null): id is string =>
    Boolean(id && accounts.some((a) => a.id === id))
  if (activeAccountIds.length === 1 && hasAccount(activeAccountIds[0])) {
    return activeAccountIds[0]
  }
  if (activeWorkspaceId) {
    const ws = workspaces.find((w) => w.id === activeWorkspaceId)
    if (ws && ws.accountIds.length > 0) {
      const primaryInWs = ws.accountIds.find((id) => hasAccount(id))
      if (primaryInWs) return primaryInWs
    }
  }
  if (hasAccount(defaultSendingAccountId)) {
    return defaultSendingAccountId
  }
  if (activeAccountIds.length > 0) {
    const firstActive = activeAccountIds.find((id) => hasAccount(id))
    if (firstActive) return firstActive
  }
  return accounts[0]?.id || ''
}

interface PendingCalendarDeleteJob {
  id: number
  eventIds: string[]
  timerId: number | null
  undoId: number | null
  settled: boolean
  commit: () => Promise<void>
}
const pendingCalendarDeletes = new Map<number, PendingCalendarDeleteJob>()
let nextCalendarDeleteJobId = 1
let beforeUnloadCalendarHooked = false

interface PendingUndoSendJob {
  id: number
  timerId: number | null
  undoId: number | null
  settled: boolean
  draftKey: string | null
  draftRestore: Partial<ComposerState> | null
  flush: () => Promise<void>
  undo: () => Promise<void>
}
export const draftSendKey = (accountId: string, draftRemoteId: string): string => `${accountId}|${draftRemoteId}`
const pendingUndoSends = new Map<number, PendingUndoSendJob>()
let nextUndoSendJobId = 1
// Autosaves of messages now being sent or put in Drafts, with the number under way for each
const autosavesBeingSent = new Map<string, number>()

/** True while a message with this autosave is going out or into Drafts: its text is no longer unfinished work to restore. */
export const isAutosaveBeingSent = (autosaveKey: string): boolean => autosavesBeingSent.has(autosaveKey)

/** Marks an autosave as belonging to a message on its way; call the result when it has arrived. */
export function holdAutosave(autosaveKey: string | undefined): () => void {
  if (!autosaveKey) return () => undefined
  autosavesBeingSent.set(autosaveKey, (autosavesBeingSent.get(autosaveKey) ?? 0) + 1)
  return () => {
    const left = (autosavesBeingSent.get(autosaveKey) ?? 1) - 1
    if (left > 0) autosavesBeingSent.set(autosaveKey, left)
    else autosavesBeingSent.delete(autosaveKey)
  }
}

let beforeUnloadUndoSendHooked = false

interface PendingHoldReleaseJob {
  id: number
  batchIds: string[]
  timerId: number | null
  settled: boolean
  flush: () => Promise<void>
  cancel: () => void
}
const pendingHoldReleases = new Map<number, PendingHoldReleaseJob>()
let nextHoldReleaseJobId = 1
let beforeUnloadHoldReleaseHooked = false

const LEGACY_COMPOSER_DRAFT_PREFIX = 'everybox:composerDraft:'

export function clearLegacyComposerLocalStorage(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 0
  let removed = 0
  try {
    const keys: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)
      if (k && k.startsWith(LEGACY_COMPOSER_DRAFT_PREFIX)) keys.push(k)
    }
    for (const k of keys) {
      window.localStorage.removeItem(k)
      removed++
    }
  } catch {
    // ignore storage errors
  }
  return removed
}

type ActiveComposerFlushFn = () => { saved: boolean }
let activeComposerFlush: ActiveComposerFlushFn | null = null
let activeComposerDirtyCheck: (() => boolean) | null = null
let nextComposerSessionId = 1

export function registerComposerFlush(fn: ActiveComposerFlushFn | null): void {
  activeComposerFlush = fn
}

export function registerComposerDirtyCheck(fn: (() => boolean) | null): void {
  activeComposerDirtyCheck = fn
}

let inlineReplyDirtyCheck: (() => boolean) | null = null
let popoutDeleteInFlight = false
const POPOUT_DELETE_FAILED = 'Could not delete this email. Try again.'

/** The reader registers this so a pop-out is not closed over reply text typed into it */
export function registerInlineReplyDirtyCheck(fn: (() => boolean) | null): void {
  inlineReplyDirtyCheck = fn
}

/** A message is being written where emails are read, covering the open one */
export const isComposerInPane = (s: Pick<AppState, 'composer' | 'readingPane'>): boolean =>
  Boolean(s.readingPane && s.composer.open && !s.composer.minimized && !s.composer.popout)

export function isSameComposerDraft(
  current: ComposerState,
  incoming?: Partial<ComposerState>
): boolean {
  if (!current.open) return false
  const incomingMode = incoming?.mode || 'new'
  if (current.draftThreadId && incoming?.draftThreadId) {
    return current.draftThreadId === incoming.draftThreadId
  }
  if (current.draftRemoteId && incoming?.draftRemoteId) {
    return current.draftRemoteId === incoming.draftRemoteId
  }
  if (current.replyToThreadId && incoming?.replyToThreadId) {
    const hasIncomingReplyPayload = Boolean(
      incoming?.body?.trim() ||
        incoming?.bodyHtml?.trim() ||
        incoming?.attachments?.some((a) => !a.forwardOf)
    )
    if (hasIncomingReplyPayload) return false
    return current.replyToThreadId === incoming.replyToThreadId && current.mode === incomingMode
  }
  if (
    current.mode === 'new' &&
    !current.draftThreadId &&
    !current.draftRemoteId &&
    !current.replyToThreadId &&
    incomingMode === 'new' &&
    !incoming?.draftThreadId &&
    !incoming?.draftRemoteId &&
    !incoming?.replyToThreadId
  ) {
    const hasIncomingPayload = Boolean(
      incoming?.to?.trim() ||
        incoming?.cc?.trim() ||
        incoming?.bcc?.trim() ||
        incoming?.subject?.trim() ||
        incoming?.body?.trim() ||
        incoming?.bodyHtml?.trim() ||
        (incoming?.attachments && incoming.attachments.length > 0)
    )
    if (hasIncomingPayload) return false
    if (incoming?.accountId && current.accountId && incoming.accountId !== current.accountId) {
      return false
    }
    return true
  }
  return false
}

const SIDEBAR_TREE_STORAGE_KEY = 'everybox_sidebar_tree_v1'
const RECENT_MOVED_FOLDERS_STORAGE_KEY = 'everybox_recent_moved_folders_v1'
const MAX_RECENT_MOVED_FOLDERS = 6

interface PersistedSidebarTreeState {
  expandedAccountIds: Record<string, boolean>
  expandedFolderIds: Record<string, boolean>
  showHiddenFoldersByAccount: Record<string, boolean>
}

function toBoolRecord(val: unknown): Record<string, boolean> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {}
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return out
}

function loadSidebarTreeState(): PersistedSidebarTreeState {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_TREE_STORAGE_KEY)
    if (!raw) {
      return { expandedAccountIds: {}, expandedFolderIds: {}, showHiddenFoldersByAccount: {} }
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      expandedAccountIds: toBoolRecord(parsed.expandedAccountIds),
      expandedFolderIds: toBoolRecord(parsed.expandedFolderIds),
      showHiddenFoldersByAccount: toBoolRecord(parsed.showHiddenFoldersByAccount)
    }
  } catch {
    return { expandedAccountIds: {}, expandedFolderIds: {}, showHiddenFoldersByAccount: {} }
  }
}

const SIDEBAR_TREE_SAVE_DEBOUNCE_MS = 300
let pendingSidebarTreeState: PersistedSidebarTreeState | null = null
let sidebarTreeSaveTimer: ReturnType<typeof setTimeout> | null = null
let sidebarTreeFlushListenerBound = false

function writeSidebarTreeStateNow(state: PersistedSidebarTreeState): void {
  try {
    window.localStorage.setItem(SIDEBAR_TREE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function flushSidebarTreeState(): void {
  if (sidebarTreeSaveTimer !== null) {
    clearTimeout(sidebarTreeSaveTimer)
    sidebarTreeSaveTimer = null
  }
  if (pendingSidebarTreeState !== null) {
    const toWrite = pendingSidebarTreeState
    pendingSidebarTreeState = null
    writeSidebarTreeStateNow(toWrite)
  }
}

function ensureSidebarTreeFlushListener(): void {
  if (sidebarTreeFlushListenerBound || typeof window === 'undefined') return
  sidebarTreeFlushListenerBound = true
  window.addEventListener('beforeunload', flushSidebarTreeState)
}

function saveSidebarTreeState(state: PersistedSidebarTreeState): void {
  pendingSidebarTreeState = state
  ensureSidebarTreeFlushListener()
  if (sidebarTreeSaveTimer !== null) {
    clearTimeout(sidebarTreeSaveTimer)
  }
  sidebarTreeSaveTimer = setTimeout(() => {
    sidebarTreeSaveTimer = null
    const toWrite = pendingSidebarTreeState
    pendingSidebarTreeState = null
    if (toWrite !== null) {
      writeSidebarTreeStateNow(toWrite)
    }
  }, SIDEBAR_TREE_SAVE_DEBOUNCE_MS)
}

function loadRecentMovedFolderIds(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_MOVED_FOLDERS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, MAX_RECENT_MOVED_FOLDERS)
  } catch {
    return []
  }
}

function saveRecentMovedFolderIds(ids: string[]): void {
  try {
    window.localStorage.setItem(
      RECENT_MOVED_FOLDERS_STORAGE_KEY,
      JSON.stringify(ids.slice(0, MAX_RECENT_MOVED_FOLDERS))
    )
  } catch {
    // Ignore storage errors
  }
}

const initialSidebarTree = loadSidebarTreeState()
const initialRecentMovedFolderIds = loadRecentMovedFolderIds()

function shouldAutoSelectTopThread(
  state: Pick<AppState, 'activeView' | 'activeMailbox' | 'settings'>
): boolean {
  if (state.activeView !== 'mail') return false
  if (state.activeMailbox === 'subscriptions' || state.activeMailbox === 'scheduled') return false
  const uiTheme = state.settings?.uiTheme || 'everybox'
  if (uiTheme === 'gmail') {
    if (typeof window === 'undefined') return false
    try {
      return window.localStorage?.getItem('everybox:gmail:splitPane') === '1'
    } catch {
      return false
    }
  }
  if (uiTheme === 'everybox' && typeof window !== 'undefined') {
    const width = window.innerWidth || 0
    if (width > 0 && width < 720) return false
  }
  return true
}

export const useAppStore = create<AppState>((set, get) => ({
  settings: null,
  accounts: [],
  workspaces: [],
  folders: [],
  snippets: [],
  counts: {},
  activeAccountIds: [],
  activeWorkspaceId: 'ws-all',

  activeView: 'mail',
  activeMailbox: 'inbox',
  activeCategory: 'all',
  activeFolderName: null,

  expandedAccountIds: initialSidebarTree.expandedAccountIds,
  expandedFolderIds: initialSidebarTree.expandedFolderIds,
  showHiddenFoldersByAccount: initialSidebarTree.showHiddenFoldersByAccount,
  moveToPopover: null,
  recentMovedFolderIds: initialRecentMovedFolderIds,

  threads: [],
  visibleThreadIds: [],
  selectedThreadId: null,
  selectedThread: null,
  switchingMailbox: false,
  inboxHomeRequested: false,
  selectionIsAutoDefault: false,
  lastSelectedThreadByAccount: {},
  checkedThreadIds: [],
  lastCheckedThreadId: null,
  searchQuery: '',
  parsedSearch: null,
  searchIncludeTrash: false,
  searchScopeAccountId: null,
  subscriptions: [],
  subscriptionsLoading: false,
  scheduledEmails: [],
  failedRemoteMutations: [],

  todayEvents: [],
  calendarEvents: [],

  reminders: [],
  preDrafts: [],
  threadAiMeta: {},
  autopilotRules: [],
  autopilotLogs: [],
  habitSuggestions: [],
  senderProfiles: [],
  activeHabitToast: null,
  voiceProfiles: [],

  sidebarVisible: true,
  assistantOpen: false,
  assistantDraftPrompt: null,
  assistantDraftAskedAbout: null,
  autopilotDraftPrompt: null,
  pendingSummarizeThreadId: null,
  pendingDraftThreadId: null,
  pendingCalendarDraft: null,
  pendingCalendarEvent: null,
  pendingDeletedCalendarEventIds: [],
  commandPaletteOpen: false,
  shortcutHelpOpen: false,
  confirmDialog: null,
  settingsOpen: false,
  settingsInitialTab: 'accounts',
  settingsInitialSection: null,
  settingsEditAccountId: null,
  composer: {
    open: false,
    minimized: false,
    sessionId: 0,
    mode: 'new',
    accountId: '',
    to: '',
    cc: '',
    bcc: '',
    subject: '',
    body: ''
  },
  toast: null,
  undoStack: [],
  draftSends: {},
  readingPane: false,
  isSyncing: false,
  accountSyncProgress: {},
  appVersion: '',
  versionInfo: null,
  updateStatus: null,
  updateProgress: null,
  updateDialogOpen: false,
  checkingForUpdates: false,
  applyingUpdate: false,

  applySyncProgress: (progress) => {
    set((state) => {
      const next = { ...state.accountSyncProgress }
      if (progress.done) {
        delete next[progress.accountId]
      } else {
        next[progress.accountId] = progress
      }
      return { accountSyncProgress: next }
    })
  },

  bootstrap: async () => {
    clearLegacyComposerLocalStorage()
    const [settings, accounts, workspaces, snippets, appVersion, versionInfo] = await Promise.all([
      window.glassmail.getSettings(),
      window.glassmail.listAccounts(),
      window.glassmail.listWorkspaces(),
      window.glassmail.listSnippets(),
      window.glassmail.getAppVersion().catch(() => ''),
      window.glassmail.getVersionInfo?.().catch(() => null) ?? Promise.resolve(null)
    ])
    configureRegion(settings, window.glassmail.systemLocale)
    document.documentElement.setAttribute('data-theme', settings.theme)
    document.documentElement.setAttribute('data-ui-theme', settings.uiTheme || 'everybox')
    set({
      settings,
      accounts,
      workspaces,
      snippets,
      appVersion: versionInfo?.appVersion || appVersion,
      versionInfo
    })
    await get().refreshAll()
  },

  refreshAll: async () => {
    if (refreshAllInFlight) {
      refreshAllPending = true
      await refreshAllInFlight
      return
    }

    const run = async () => {
      do {
        refreshAllPending = false
        const { activeAccountIds } = get()
        const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
        const [
          accounts,
          workspaces,
          folders,
          counts,
          snippets,
          reminders,
          preDrafts,
          autopilotRules,
          autopilotLogs,
          habitSuggestions,
          senderProfiles,
          voiceProfiles,
          failedRemoteMutations
        ] = await Promise.all([
          window.glassmail.listAccounts(),
          window.glassmail.listWorkspaces(),
          window.glassmail.listFolders(),
          window.glassmail.getMailboxCounts(filterIds),
          window.glassmail.listSnippets(),
          window.glassmail.listReminders(filterIds),
          window.glassmail.listPreDrafts(),
          window.glassmail.listAutopilotRules(),
          window.glassmail.listAutopilotLogs(50),
          window.glassmail.listHabitSuggestions('pending'),
          window.glassmail.listSenderProfiles(40),
          window.glassmail.listVoiceProfiles(),
          window.glassmail.listFailedRemoteMutations?.(filterIds) ?? Promise.resolve([])
        ])
        const patch = buildChangedPatch(get(), {
          accounts,
          workspaces,
          folders,
          counts,
          snippets,
          reminders,
          preDrafts,
          autopilotRules,
          autopilotLogs,
          habitSuggestions,
          senderProfiles,
          voiceProfiles,
          failedRemoteMutations
        })
        if (patch) {
          set(patch)
        }
        await Promise.all([get().refreshThreads(), get().refreshTodayEvents()])
        notifyDataUpdateTopics('all')
      } while (refreshAllPending)
    }

    refreshAllInFlight = run().finally(() => {
      refreshAllInFlight = null
    })
    await refreshAllInFlight
  },

  refreshActiveScope: async (opts) => {
    const { activeAccountIds, activeView, inboxHomeRequested } = get()
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    const wantCounts = opts?.includeCounts !== false
    const wantCalendar = activeView === 'calendar' || inboxHomeRequested

    const tasks: Promise<void>[] = []
    if (wantCounts && window.glassmail?.getMailboxCounts) {
      tasks.push(
        window.glassmail.getMailboxCounts(filterIds).then((counts) => {
          set((s) => {
            const nextCounts = preserveRefIfEqual(s.counts, counts)
            return nextCounts === s.counts ? s : { counts: nextCounts }
          })
        })
      )
    }
    tasks.push(get().refreshThreads())
    if (wantCalendar) {
      tasks.push(get().refreshTodayEvents())
    }
    await Promise.all(tasks)
  },

  refreshTopics: async (payload?: DataUpdatePayload) => {
    const incoming = normalizeDataUpdateTopics(payload)
    if (incoming === 'all' && !refreshTopicsInFlight) {
      await get().refreshAll()
      return
    }

    const mergePending = (next: Set<DataUpdateTopic> | 'all') => {
      if (refreshTopicsPending === 'all' || next === 'all') {
        refreshTopicsPending = 'all'
        return
      }
      if (!refreshTopicsPending) {
        refreshTopicsPending = new Set(next)
      } else {
        for (const topic of next) refreshTopicsPending.add(topic)
      }
    }

    mergePending(incoming)
    if (refreshTopicsInFlight) {
      await refreshTopicsInFlight
      return
    }

    const run = async () => {
      while (refreshTopicsPending) {
        const batch = refreshTopicsPending
        refreshTopicsPending = null

        if (batch === 'all') {
          await get().refreshAll()
          continue
        }

        const { activeAccountIds } = get()
        const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
        const wantMail = batch.has('mail')
        const wantThreads = wantMail || batch.has('threads')
        const wantAccounts = wantMail || batch.has('accounts')
        const wantWorkspaces = batch.has('workspaces')
        const wantFolders = wantMail || batch.has('folders')
        const wantCounts = wantMail || batch.has('threads') || batch.has('counts')
        const wantSnippets = batch.has('snippets') || batch.has('settings')
        const wantReminders = batch.has('reminders')
        const wantPreDrafts = wantThreads || batch.has('predrafts')
        const wantAutopilot = batch.has('autopilot') || batch.has('habits')
        const wantHabits = batch.has('habits')
        const wantProfiles = batch.has('profiles')
        const wantVoiceProfiles = wantProfiles || batch.has('settings')
        const wantSenderProfiles = wantProfiles || batch.has('habits')
        const wantSettings = batch.has('settings')
        const wantCalendar = batch.has('calendar')

        const patch: Partial<AppState> = {}
        const tasks: Promise<void>[] = []

        if (wantSettings) {
          tasks.push(
            window.glassmail.getSettings().then((settings) => {
              patch.settings = settings
              configureRegion(settings)
              if (typeof document !== 'undefined') {
                document.documentElement.setAttribute('data-theme', settings.theme)
                document.documentElement.setAttribute('data-ui-theme', settings.uiTheme || 'everybox')
              }
            })
          )
        }

        if (wantAccounts) {
          tasks.push(
            window.glassmail.listAccounts().then((accounts) => {
              patch.accounts = accounts
            })
          )
        }
        if (wantWorkspaces) {
          tasks.push(
            window.glassmail.listWorkspaces().then((workspaces) => {
              patch.workspaces = workspaces
            })
          )
        }
        if (wantFolders) {
          tasks.push(
            window.glassmail.listFolders().then((folders) => {
              patch.folders = folders
            })
          )
        }
        if (wantCounts) {
          tasks.push(
            window.glassmail.getMailboxCounts(filterIds).then((counts) => {
              patch.counts = counts
            })
          )
        }
        if (wantCounts || wantAccounts) {
          tasks.push(
            (window.glassmail.listFailedRemoteMutations?.(filterIds) ?? Promise.resolve([])).then(
              (failedRemoteMutations) => {
                patch.failedRemoteMutations = failedRemoteMutations
              }
            )
          )
        }
        if (wantSnippets) {
          tasks.push(
            window.glassmail.listSnippets().then((snippets) => {
              patch.snippets = snippets
            })
          )
        }
        if (wantReminders) {
          tasks.push(
            window.glassmail.listReminders(filterIds).then((reminders) => {
              patch.reminders = reminders
            })
          )
        }
        if (wantPreDrafts) {
          tasks.push(
            window.glassmail.listPreDrafts().then((preDrafts) => {
              patch.preDrafts = preDrafts
            })
          )
        }
        if (wantAutopilot) {
          tasks.push(
            window.glassmail.listAutopilotRules().then((autopilotRules) => {
              patch.autopilotRules = autopilotRules
            }),
            window.glassmail.listAutopilotLogs(50).then((autopilotLogs) => {
              patch.autopilotLogs = autopilotLogs
            })
          )
        }
        if (wantHabits) {
          tasks.push(
            window.glassmail.listHabitSuggestions('pending').then((habitSuggestions) => {
              patch.habitSuggestions = habitSuggestions
            })
          )
        }
        if (wantSenderProfiles) {
          tasks.push(
            window.glassmail.listSenderProfiles(40).then((senderProfiles) => {
              patch.senderProfiles = senderProfiles
            })
          )
        }
        if (wantVoiceProfiles) {
          tasks.push(
            window.glassmail.listVoiceProfiles().then((voiceProfiles) => {
              patch.voiceProfiles = voiceProfiles
            })
          )
        }

        if (tasks.length > 0) {
          await Promise.all(tasks)
          if (Object.keys(patch).length > 0) {
            const changedPatch = buildChangedPatch(get(), patch)
            if (changedPatch) {
              set(changedPatch)
            }
          }
        }

        const followUps: Promise<void>[] = []
        if (wantThreads) followUps.push(get().refreshThreads({ passive: true }))
        if (wantCalendar) followUps.push(get().refreshTodayEvents())
        if (followUps.length > 0) {
          await Promise.all(followUps)
        }
        notifyDataUpdateTopics(batch)
      }
    }

    refreshTopicsInFlight = run().finally(() => {
      refreshTopicsInFlight = null
    })
    await refreshTopicsInFlight
  },

  refreshThreads: async (opts) => {
    const {
      activeAccountIds,
      activeMailbox,
      activeCategory,
      activeFolderName,
      searchQuery,
      searchIncludeTrash,
      searchScopeAccountId
    } = get()
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    const prevThreadsCount = get().threads.length
    const prevOrdered = resolveOrderedThreadIds(get().threads, get().visibleThreadIds)

    const reconcileSelection = async (filtered: ThreadSummary[], nextVisible: string[]) => {
      const orderedIds = resolveOrderedThreadIds(filtered, nextVisible)
      const state = get()
      const autoSelect = !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
      const selId = state.selectedThreadId

      if (selId) {
        const cur = state.selectedThread
        const summary = filtered.find((t) => t.id === selId)
        if (!summary) {
          if (autoSelect) {
            const prevIdx = prevOrdered.indexOf(selId)
            const nextId =
              (prevIdx !== -1 ? (orderedIds[prevIdx] ?? orderedIds[prevIdx - 1]) : null) ?? orderedIds[0] ?? null
            if (nextId) {
              await get().selectThread(nextId, { autoDefault: true, markRead: !opts?.passive })
            } else {
              await get().selectThread(null, { keepHome: false })
            }
            return
          }
          const detail = await window.glassmail.getThread(selId)
          if (get().selectedThreadId === selId) {
            set(detail ? { selectedThread: detail } : { selectedThreadId: null, selectedThread: null })
          }
          return
        }
        // Keep selected thread fresh if open — only re-fetch when it actually changed (or has unresolved cid: images)
        // so background syncs & unrelated actions don't re-sanitize and re-mount the open email.
        const needsReload =
          !cur ||
          cur.id !== selId ||
          cur.messageCount !== summary.messageCount ||
          cur.lastMessageAt !== summary.lastMessageAt ||
          cur.isStarred !== summary.isStarred ||
          cur.isRead !== summary.isRead ||
          cur.folderRole !== summary.folderRole ||
          cur.messages.some((m) => m.bodyHtml && m.bodyHtml.includes('cid:'))
        if (needsReload) {
          const detail = await window.glassmail.getThread(selId)
          if (get().selectedThreadId === selId) {
            set({ selectedThread: detail })
          }
        }
        return
      }

      if (autoSelect && orderedIds.length > 0) {
        const markRead = !(opts?.passive && prevThreadsCount === 0)
        await get().selectThread(orderedIds[0], { autoDefault: true, markRead })
      }
    }

    if (searchQuery.trim()) {
      // Top search searches All Accounts by default, or a single account when explicitly scoped in the search bar
      const reqId = ++searchRequestSeq
      const searchAccountIds = searchScopeAccountId ? [searchScopeAccountId] : undefined
      const { parsed, threads } = await window.glassmail.searchMail(searchQuery, searchAccountIds, searchIncludeTrash)
      if (reqId !== searchRequestSeq || get().searchQuery !== searchQuery) return
      const filtered = pendingRemovedThreadIds.size > 0 ? threads.filter((t) => !pendingRemovedThreadIds.has(t.id)) : threads
      const present = new Set(filtered.map((t) => t.id))
      const nextVisible = get().visibleThreadIds.filter((id) => present.has(id))
      const searchPatch = buildChangedPatch(get(), {
        parsedSearch: parsed,
        threads: filtered,
        visibleThreadIds: nextVisible
      })
      if (searchPatch) set(searchPatch)
      void get().loadThreadAiMetaBatch(filtered.map((t) => t.id))
      await reconcileSelection(filtered, nextVisible)
      return
    }

    const listReqId = ++searchRequestSeq
    if (activeMailbox === 'subscriptions') {
      set({ subscriptionsLoading: true })
      try {
        const subs = await window.glassmail.listSubscriptions(filterIds)
        if (listReqId === searchRequestSeq) {
          const subsPatch = buildChangedPatch(get(), { subscriptions: subs, parsedSearch: null })
          if (subsPatch) set(subsPatch)
        }
      } finally {
        set({ subscriptionsLoading: false })
      }
      return
    }
    if (activeMailbox === 'scheduled') {
      const sched = await window.glassmail.listScheduledEmails(filterIds)
      const schedPatch = buildChangedPatch(get(), { scheduledEmails: sched })
      if (schedPatch) set(schedPatch)
    }

    const threads = await window.glassmail.listThreads({
      accountIds: filterIds,
      mailbox: activeMailbox,
      category: activeMailbox === 'inbox' ? activeCategory : 'all',
      folderName: activeFolderName || undefined
    })
    if (listReqId !== searchRequestSeq && get().searchQuery.trim()) return
    const filtered = pendingRemovedThreadIds.size > 0 ? threads.filter((t) => !pendingRemovedThreadIds.has(t.id)) : threads
    const present = new Set(filtered.map((t) => t.id))
    const nextVisible = get().visibleThreadIds.filter((id) => present.has(id))
    const listPatch = buildChangedPatch(get(), {
      threads: filtered,
      visibleThreadIds: nextVisible,
      parsedSearch: null
    })
    if (listPatch) set(listPatch)
    void get().loadThreadAiMetaBatch(filtered.map((t) => t.id))
    await reconcileSelection(filtered, nextVisible)
  },

  refreshTodayEvents: async () => {
    const { activeAccountIds } = get()
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const end = new Date(start.getTime() + 2 * 86400_000)
    const todayEvents = await window.glassmail.listCalendarEvents(start.getTime(), end.getTime(), filterIds)
    set((s) => {
      const next = preserveRefIfEqual(s.todayEvents, todayEvents)
      return next === s.todayEvents ? s : { todayEvents: next }
    })
  },

  selectThread: async (threadId, opts) => {
    if (!threadId) {
      set({
        selectedThreadId: null,
        selectedThread: null,
        selectionIsAutoDefault: false,
        inboxHomeRequested: opts?.keepHome !== false
      })
      return
    }
    if (!opts?.keepComposer && !opts?.autoDefault && isComposerInPane(get())) get().minimizeComposer()
    // An email behind the message being written has not been seen
    const shouldMarkRead = opts?.markRead !== false && !isComposerInPane(get())
    set({
      selectedThreadId: threadId,
      inboxHomeRequested: false,
      selectionIsAutoDefault: Boolean(opts?.autoDefault)
    })
    if (!window.glassmail?.getThread) return
    const detail = await window.glassmail.getThread(threadId)
    // Ignore stale response if the user already clicked another email
    if (get().selectedThreadId !== threadId) return
    const wasUnread = Boolean(detail && !detail.isRead)
    const markAsReadNow = wasUnread && shouldMarkRead
    const displayDetail = markAsReadNow && detail ? { ...detail, isRead: true } : detail
    let missingReadDeltaThread = false
    let touchedCustomFolder = false
    set((s) => {
      const readDelta = markAsReadNow
        ? applyOptimisticReadDelta(
            {
              threads: s.threads,
              selectedThread: detail,
              counts: s.counts,
              accounts: s.accounts,
              folders: s.folders
            },
            [threadId],
            true
          )
        : null
      if (readDelta?.missingAnyThread) missingReadDeltaThread = true
      if (readDelta?.touchedCustomFolder) touchedCustomFolder = true
      return {
        selectedThread: displayDetail,
        threads: readDelta ? readDelta.threads : s.threads,
        counts: readDelta ? readDelta.counts : s.counts,
        accounts: readDelta ? readDelta.accounts : s.accounts,
        folders: readDelta ? readDelta.folders : s.folders,
        lastSelectedThreadByAccount: detail
          ? { ...s.lastSelectedThreadByAccount, [detail.accountId]: threadId }
          : s.lastSelectedThreadByAccount
      }
    })
    if (!get().threadAiMeta[threadId] && window.glassmail?.getThreadAiMeta) {
      void window.glassmail.getThreadAiMeta(threadId).then((meta) => {
        if (meta) {
          set((s) => ({ threadAiMeta: mergeThreadAiMeta(s.threadAiMeta, { [threadId]: meta }) }))
        }
      })
    }
    if (markAsReadNow && window.glassmail?.setRead) {
      void window.glassmail.setRead([threadId], true).then((res) => {
        if (res && res.ok === false) {
          void get().refreshAll()
        } else if (missingReadDeltaThread || touchedCustomFolder) {
          scheduleCountsReconcile(450, {
            includeAccounts: missingReadDeltaThread,
            includeFolders: touchedCustomFolder || missingReadDeltaThread
          })
        }
      })
    }
  },

  setVisibleThreadIds: (ids) => {
    const state = get()
    const cur = state.visibleThreadIds
    const unchanged = cur.length === ids.length && cur.every((id, i) => id === ids[i])
    if (!unchanged) {
      set({ visibleThreadIds: ids })
    }
    if (ids.length === 0) return
    const autoSelect = !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
    if (!autoSelect) return
    if (!state.selectedThreadId) {
      void get().selectThread(ids[0], { keepComposer: true })
    } else if (state.selectionIsAutoDefault) {
      set({ selectionIsAutoDefault: false })
      if (state.selectedThreadId !== ids[0]) {
        void get().selectThread(ids[0], { keepComposer: true })
      }
    }
  },

  setActiveView: (view) => {
    set({ activeView: view })
    if (view === 'subscriptions') {
      void get().setActiveMailbox('subscriptions')
    }
  },

  setActiveMailbox: async (mailbox) => {
    cancelPendingSearchDebounce()
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeView: mailbox === 'subscriptions' ? 'subscriptions' : 'mail',
      activeMailbox: mailbox,
      activeFolderName: null,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: false,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null,
      searchQuery: '',
      parsedSearch: null
    })
    try {
      await get().refreshThreads()
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
  },

  setActiveCategory: async (cat) => {
    set({
      activeCategory: cat,
      visibleThreadIds: [],
      inboxHomeRequested: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
    await get().refreshThreads()
  },

  setActiveFolder: async (folderName) => {
    cancelPendingSearchDebounce()
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeView: 'mail',
      activeFolderName: folderName,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: false,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
    try {
      await get().refreshActiveScope()
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
    if (folderName) {
      const activeIds = get().activeAccountIds
      const filterIds = activeIds.length > 0 ? activeIds : undefined
      triggerBackgroundFolderSync(folderName, filterIds)
    }
  },

  // ---- Multi-Account Focus Toggles ----
  selectAllAccounts: async () => {
    const behavior = get().settings?.accountSwitchBehavior || 'first-email'
    const stayOnHome = get().inboxHomeRequested || behavior === 'home'
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeAccountIds: [],
      activeWorkspaceId: 'ws-all',
      activeFolderName: null,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: stayOnHome,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
    try {
      await get().refreshActiveScope()
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
  },

  soloAccount: async (accountId) => {
    const current = get().activeAccountIds
    const wasOnHome = get().inboxHomeRequested
    // If already soloed on this account, clicking again returns to All Accounts
    if (current.length === 1 && current[0] === accountId) {
      await get().selectAllAccounts()
      return
    }
    const behavior = get().settings?.accountSwitchBehavior || 'first-email'
    const stayOnHome = wasOnHome || behavior === 'home'
    const rememberedThreadId = behavior === 'last-email' ? get().lastSelectedThreadByAccount[accountId] : undefined
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeAccountIds: [accountId],
      activeWorkspaceId: null,
      activeFolderName: null,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: stayOnHome,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
    try {
      await get().refreshActiveScope()

      // If Inbox Home was explicitly requested (or configured for account switches), keep it open
      if (stayOnHome) return

      if (behavior === 'last-email' && rememberedThreadId) {
        if (rememberedThreadId !== get().selectedThreadId && get().threads.some((t) => t.id === rememberedThreadId)) {
          await get().selectThread(rememberedThreadId, { keepComposer: true })
        }
      }
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
  },

  selectAccountMailbox: async (accountId, mailbox, folderName = null) => {
    cancelPendingSearchDebounce()
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeAccountIds: [accountId],
      activeWorkspaceId: null,
      activeView: mailbox === 'subscriptions' ? 'subscriptions' : 'mail',
      activeMailbox: mailbox,
      activeFolderName: folderName,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: false,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      searchQuery: '',
      parsedSearch: null
    })
    try {
      await get().refreshActiveScope()
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
    if (folderName) {
      triggerBackgroundFolderSync(folderName, [accountId])
    }
  },

  toggleAccountFilter: async (accountId) => {
    const { activeAccountIds, accounts } = get()
    let next: string[]
    if (activeAccountIds.length === 0) {
      // Currently showing all -> unchecking one means show all OTHER accounts
      next = accounts.map((a) => a.id).filter((id) => id !== accountId)
    } else if (activeAccountIds.includes(accountId)) {
      next = activeAccountIds.filter((id) => id !== accountId)
    } else {
      next = [...activeAccountIds, accountId]
    }
    // If all accounts are now checked (or none), normalize back to All ([])
    if (next.length === 0 || next.length === accounts.length) {
      next = []
    }
    const behavior = get().settings?.accountSwitchBehavior || 'first-email'
    const stayOnHome = get().inboxHomeRequested || behavior === 'home'
    const rememberedThreadId =
      behavior === 'last-email' && next.length === 1 ? get().lastSelectedThreadByAccount[next[0]] : undefined
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeAccountIds: next,
      activeWorkspaceId: next.length === 0 ? 'ws-all' : null,
      activeFolderName: null,
      visibleThreadIds: [],
      ...(stayOnHome ? { selectedThreadId: null, selectedThread: null, selectionIsAutoDefault: false } : {}),
      switchingMailbox: true,
      inboxHomeRequested: stayOnHome
    })
    try {
      await get().refreshActiveScope()
      if (stayOnHome) return
      if (behavior === 'last-email' && rememberedThreadId) {
        if (rememberedThreadId !== get().selectedThreadId && get().threads.some((t) => t.id === rememberedThreadId)) {
          await get().selectThread(rememberedThreadId, { keepComposer: true })
        }
      }
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
  },

  selectWorkspace: async (ws) => {
    const behavior = get().settings?.accountSwitchBehavior || 'first-email'
    const stayOnHome = get().inboxHomeRequested || behavior === 'home'
    const rememberedThreadId =
      behavior === 'last-email' && ws.accountIds.length === 1
        ? get().lastSelectedThreadByAccount[ws.accountIds[0]]
        : undefined
    const switchSeq = ++mailboxSwitchSeq
    set({
      activeAccountIds: ws.accountIds,
      activeWorkspaceId: ws.id,
      activeFolderName: null,
      visibleThreadIds: [],
      selectedThreadId: null,
      selectedThread: null,
      switchingMailbox: true,
      inboxHomeRequested: stayOnHome,
      selectionIsAutoDefault: false,
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
    try {
      await get().refreshActiveScope()
      if (stayOnHome) return
      if (behavior === 'last-email' && rememberedThreadId) {
        if (rememberedThreadId !== get().selectedThreadId && get().threads.some((t) => t.id === rememberedThreadId)) {
          await get().selectThread(rememberedThreadId, { keepComposer: true })
        }
      }
    } finally {
      if (switchSeq === mailboxSwitchSeq) {
        set({ switchingMailbox: false })
      }
    }
  },

  runSearch: async (query, opts) => {
    set({ searchQuery: query, activeView: 'mail', inboxHomeRequested: false })
    cancelPendingSearchDebounce()
    if (!query.trim()) {
      ++searchRequestSeq
      set({ parsedSearch: null })
      await get().refreshThreads()
      return
    }
    if (opts?.immediate) {
      await get().refreshThreads()
      return
    }
    await new Promise<void>((resolve) => {
      searchDebounceResolve = resolve
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null
        const done = searchDebounceResolve
        searchDebounceResolve = null
        void get()
          .refreshThreads()
          .finally(() => done?.())
      }, SEARCH_DEBOUNCE_MS)
    })
  },

  clearSearch: async () => {
    cancelPendingSearchDebounce()
    ++searchRequestSeq
    set({ searchQuery: '', parsedSearch: null, searchIncludeTrash: false, visibleThreadIds: [], inboxHomeRequested: false })
    await get().refreshThreads()
  },

  dismissSearchPill: async (pill) => {
    const current = get().searchQuery
    const next = dismissSearchPillQuery(current, pill)
    if (next === current) return
    cancelPendingSearchDebounce()
    set({ searchQuery: next, activeView: 'mail' })
    await get().refreshThreads()
  },

  setSearchIncludeTrash: async (include) => {
    set({ searchIncludeTrash: include })
    await get().refreshThreads()
  },

  setSearchScopeAccountId: async (accountId) => {
    set({ searchScopeAccountId: accountId })
    if (get().searchQuery.trim()) {
      await get().refreshThreads()
    }
  },

  toggleCheckThread: (threadId) => {
    const cur = get().checkedThreadIds
    const exists = cur.includes(threadId)
    const next = exists ? cur.filter((id) => id !== threadId) : [...cur, threadId]
    set({
      checkedThreadIds: next,
      lastCheckedThreadId: next.length > 0 ? threadId : null
    })
  },

  ctrlToggleCheckThread: (threadId, orderedIds) => {
    const { checkedThreadIds, selectedThreadId } = get()
    set(computeCtrlToggleSelection(threadId, checkedThreadIds, selectedThreadId, orderedIds))
  },

  checkThreadRange: (targetId, orderedIds) => {
    const { checkedThreadIds, lastCheckedThreadId, selectedThreadId } = get()
    set(computeRangeSelection(targetId, orderedIds, checkedThreadIds, lastCheckedThreadId, selectedThreadId))
  },

  setCheckedThreads: (threadIds) => {
    const unique = Array.from(new Set(threadIds))
    set({
      checkedThreadIds: unique,
      lastCheckedThreadId: unique.length > 0 ? unique[unique.length - 1] : null
    })
  },

  clearCheckedThreads: () => set({ checkedThreadIds: [], lastCheckedThreadId: null }),

  archiveThreads: async (threadIds, opts) => {
    if (!threadIds.length) return
    const state = get()
    const { threads, visibleThreadIds, selectedThreadId, selectedThread, activeMailbox, activeFolderName } = state
    const sourceFolders = captureThreadFolders(threadIds, threads, selectedThread, activeMailbox, activeFolderName)
    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds)
    const isPopout = Boolean(opts?.isPopout)
    const shouldOptimisticallyHide = !isPopout && activeMailbox !== 'archive'
    const countDelta = applyOptimisticMoveCountsDelta(state, threadIds, 'archive', 'Archive')
    if (shouldOptimisticallyHide) {
      for (const id of threadIds) pendingRemovedThreadIds.add(id)
      set((s) => ({
        threads: s.threads.filter((t) => !removedSet.has(t.id)),
        visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
      }))
    } else {
      set((s) => ({
        selectedThread:
          s.selectedThread && removedSet.has(s.selectedThread.id)
            ? { ...s.selectedThread, folderRole: 'archive', folderName: 'Archive' }
            : s.selectedThread,
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
      }))
    }

    // Advance immediately so archiving feels instant instead of waiting for IPC + full refresh
    const nextId = shouldOptimisticallyHide
      ? resolveNextThreadAfterRemoval(
          orderedIds,
          selectedThreadId,
          removedSet,
          !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
        )
      : undefined
    const nextSelectPromise =
      nextId !== undefined
        ? nextId
          ? get().selectThread(nextId, { keepComposer: true })
          : get().selectThread(null, { keepHome: false })
        : Promise.resolve()

    get().showToast(`Archived ${threadIds.length === 1 ? 'conversation' : `${threadIds.length} conversations`}`, async () => {
      await restoreThreadFolders(sourceFolders)
      if (isPopout) {
        const restored = sourceFolders[0]
        if (restored) {
          set((s) =>
            s.selectedThread && s.selectedThread.id === restored.id
              ? {
                  selectedThread: {
                    ...s.selectedThread,
                    folderRole: restored.folderRole,
                    folderName: restored.folderName
                  }
                }
              : s
          )
        }
        return
      }
      await Promise.all([get().refreshActiveScope(), refreshAccountsAndFolders()])
    })

    try {
      const [moveRes] = await Promise.all([
        window.glassmail.moveThreads(threadIds, 'archive', 'Archive'),
        nextSelectPromise
      ])
      if (moveRes && moveRes.ok === false) {
        await get().refreshAll()
      } else if (!isPopout && (threadIds.length > 1 || countDelta.missingAnyThread || countDelta.touchedCustomFolder)) {
        scheduleCountsReconcile(450, {
          includeAccounts: countDelta.missingAnyThread,
          includeFolders: countDelta.touchedCustomFolder || countDelta.missingAnyThread
        })
      }
    } finally {
      if (shouldOptimisticallyHide) {
        for (const id of threadIds) pendingRemovedThreadIds.delete(id)
      }
    }
  },

  deleteThreadsPermanently: async (threadIds) => {
    if (!threadIds.length) return
    // Asked about in a native dialog; nothing changes when it is declined
    const res = await window.glassmail.deleteThreadsPermanently(threadIds)
    if (!res.ok) return
    const state = get()
    const { threads, visibleThreadIds, selectedThreadId } = state
    // Gmail mail is not deleted for good: it goes to Trash, or stays there
    const toTrash = state.activeMailbox === 'trash' ? [] : (res.gmailToTrash ?? [])
    const left = new Set([...(res.gmailToTrash ?? []), ...(res.gmailInTrash ?? [])])
    const drafts = res.gmailDrafts?.length ?? 0
    const deleted = threadIds.length - left.size - drafts
    const notice = [
      deleted > 0 && (deleted === 1 ? 'Permanently deleted email' : `Permanently deleted ${deleted} emails`),
      drafts > 0 && (drafts === 1 ? 'Discarded draft' : `Discarded ${drafts} drafts`),
      toTrash.length > 0 && (toTrash.length === 1 ? 'Moved Gmail email to Trash' : `Moved ${toTrash.length} Gmail emails to Trash`),
      left.size > toTrash.length && GMAIL_TRASH_NOTE
    ]
      .filter(Boolean)
      .join('. ')
    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds.filter((id) => !left.has(id)))
    set((s) => ({
      threads: s.threads.filter((t) => !removedSet.has(t.id)),
      visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
      ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
    }))
    const nextId = resolveNextThreadAfterRemoval(
      orderedIds,
      selectedThreadId,
      removedSet,
      !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
    )
    if (nextId !== undefined) {
      await (nextId ? get().selectThread(nextId, { keepComposer: true }) : get().selectThread(null, { keepHome: false }))
    }
    if (toTrash.length > 0) await get().trashThreads(toTrash, notice)
    else get().showToast(notice, undefined, 3500)
  },

  trashThreads: async (threadIds, message) => {
    if (!threadIds.length) return
    const state = get()
    const {
      threads,
      visibleThreadIds,
      selectedThreadId,
      selectedThread,
      activeMailbox,
      activeFolderName,
      searchQuery,
      searchIncludeTrash
    } = state
    if (activeMailbox === 'trash') {
      await get().deleteThreadsPermanently(threadIds)
      return
    }
    const sourceFolders = captureThreadFolders(threadIds, threads, selectedThread, activeMailbox, activeFolderName)
    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds)

    const shouldOptimisticallyHide = !(searchQuery.trim() && searchIncludeTrash)
    const countDelta = applyOptimisticMoveCountsDelta(state, threadIds, 'trash', 'Trash')
    if (shouldOptimisticallyHide) {
      for (const id of threadIds) pendingRemovedThreadIds.add(id)
      set((s) => ({
        threads: s.threads.filter((t) => !removedSet.has(t.id)),
        visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
      }))
    } else {
      set((s) => ({
        threads: s.threads.map((t) =>
          removedSet.has(t.id) ? { ...t, folderRole: 'trash', folderName: 'Trash' } : t
        ),
        selectedThread:
          s.selectedThread && removedSet.has(s.selectedThread.id)
            ? { ...s.selectedThread, folderRole: 'trash', folderName: 'Trash' }
            : s.selectedThread,
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
      }))
    }

    // Advance immediately so deleting feels instant instead of waiting for IPC + full refresh
    const nextId = shouldOptimisticallyHide
      ? resolveNextThreadAfterRemoval(
          orderedIds,
          selectedThreadId,
          removedSet,
          !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
        )
      : undefined
    const nextSelectPromise =
      nextId !== undefined
        ? nextId
          ? get().selectThread(nextId, { keepComposer: true })
          : get().selectThread(null, { keepHome: false })
        : Promise.resolve()

    get().showToast(
      message ?? (threadIds.length === 1 ? 'Deleted email' : `Deleted ${threadIds.length} emails`),
      async () => {
        await restoreThreadFolders(sourceFolders)
        const curSelected = get().selectedThread
        const restoredSelected = curSelected
          ? sourceFolders.find((snap) => snap.id === curSelected.id)
          : undefined
        if (restoredSelected) {
          set((s) =>
            s.selectedThread && s.selectedThread.id === restoredSelected.id
              ? {
                  selectedThread: {
                    ...s.selectedThread,
                    folderRole: restoredSelected.folderRole,
                    folderName: restoredSelected.folderName
                  }
                }
              : s
          )
        }
        await Promise.all([get().refreshActiveScope(), refreshAccountsAndFolders()])
      },
      5000
    )

    try {
      const [moveRes] = await Promise.all([
        window.glassmail.moveThreads(threadIds, 'trash', 'Trash'),
        nextSelectPromise
      ])
      if (moveRes && moveRes.ok === false) {
        await get().refreshAll()
      } else if (threadIds.length > 1 || countDelta.missingAnyThread || countDelta.touchedCustomFolder) {
        scheduleCountsReconcile(450, {
          includeAccounts: countDelta.missingAnyThread,
          includeFolders: countDelta.touchedCustomFolder || countDelta.missingAnyThread
        })
      }
    } finally {
      if (shouldOptimisticallyHide) {
        for (const id of threadIds) pendingRemovedThreadIds.delete(id)
      }
    }
  },

  deletePopoutThread: async (opts) => {
    const thread = get().selectedThread
    if (!thread || popoutDeleteInFlight) return
    popoutDeleteInFlight = true
    // A composer, edited inline reply or reply still in its Undo Send countdown keeps the window open
    const closeUnlessReplying = async (deleted?: DeletedThreadFolder): Promise<boolean> => {
      if (get().composer.open || inlineReplyDirtyCheck?.() || pendingUndoSends.size > 0) return false
      try {
        return (await window.glassmail.closeThreadWindowAfterDelete(deleted)).ok
      } catch {
        return false
      }
    }
    try {
      // Moving mail that is already in Trash to Trash deletes it for good on IMAP, so ask first
      const inGmail = get().accounts.some((a) => a.id === thread.accountId && a.provider === 'gmail')
      if (inGmail && thread.folderRole === 'trash') {
        get().showToast(GMAIL_TRASH_NOTE)
        return
      }
      // Gmail mail is never deleted for good, so there it goes to Trash below
      if (!inGmail && (opts?.permanent || thread.folderRole === 'trash')) {
        // The reader, and the text typed into it, goes away with the conversation
        if (inlineReplyDirtyCheck?.()) {
          get().showToast('Send or dismiss your reply before deleting this email permanently')
          return
        }
        // Asked about in a native dialog; nothing changes when it is declined
        if (!(await window.glassmail.deleteThreadsPermanently([thread.id])).ok) return
        if (!(await closeUnlessReplying())) get().showToast('Permanently deleted email', undefined, 3500)
        return
      }

      const [source] = captureThreadFolders([thread.id], [], thread, 'inbox', null)
      const deleted: DeletedThreadFolder = {
        id: source.id,
        folderRole: source.folderRole,
        folderName: source.folderName
      }
      if (!(await window.glassmail.moveThreads([thread.id], 'trash', 'Trash')).ok) {
        get().showToast(POPOUT_DELETE_FAILED)
        return
      }
      if (!(await closeUnlessReplying(deleted))) {
        // Update folderRole immediately so a second Delete asks for permanent-delete confirmation
        // even before the echoed broadcast reloads the full conversation.
        set((s) =>
          s.selectedThread && s.selectedThread.id === thread.id
            ? {
                selectedThread: {
                  ...s.selectedThread,
                  folderRole: 'trash',
                  folderName: 'Trash'
                }
              }
            : s
        )
        // This window reloads its conversation by itself when the restore is announced
        get().showToast(
          'Deleted email',
          async () => {
            await restoreThreadFolders([deleted])
            set((s) =>
              s.selectedThread && s.selectedThread.id === deleted.id
                ? {
                    selectedThread: {
                      ...s.selectedThread,
                      folderRole: deleted.folderRole,
                      folderName: deleted.folderName
                    }
                  }
                : s
            )
          },
          5000
        )
      }
    } catch {
      get().showToast(POPOUT_DELETE_FAILED)
    } finally {
      popoutDeleteInFlight = false
    }
  },

  showPopoutDeletedToast: (deleted) => {
    get().showToast(
      'Deleted email',
      async () => {
        await restoreThreadFolders([deleted])
        await get().refreshAll()
      },
      5000
    )
  },

  snoozeThreads: async (threadIds, untilMs, label) => {
    if (!threadIds.length) return
    const state = get()
    const { threads, visibleThreadIds, selectedThreadId, activeMailbox } = state
    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds)
    const shouldOptimisticallyHide = activeMailbox !== 'snoozed'
    if (shouldOptimisticallyHide) {
      for (const id of threadIds) pendingRemovedThreadIds.add(id)
      set((s) => ({
        threads: s.threads.filter((t) => !removedSet.has(t.id)),
        visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
        ...pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet)
      }))
    } else {
      set((s) => pruneCheckedThreads(s.checkedThreadIds, s.lastCheckedThreadId, removedSet))
    }

    // Optimistically advance selection just like archive/trash instead of kicking back to TodayBrief
    const nextId = shouldOptimisticallyHide
      ? resolveNextThreadAfterRemoval(
          orderedIds,
          selectedThreadId,
          removedSet,
          !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
        )
      : undefined
    const nextSelectPromise =
      nextId !== undefined
        ? nextId
          ? get().selectThread(nextId, { keepComposer: true })
          : get().selectThread(null, { keepHome: false })
        : Promise.resolve()

    get().showToast(`Snoozed until ${label}`, async () => {
      await window.glassmail.snoozeThreads(threadIds, null)
      await get().refreshAll()
    })

    try {
      await Promise.all([window.glassmail.snoozeThreads(threadIds, untilMs), nextSelectPromise])
    } finally {
      if (shouldOptimisticallyHide) {
        for (const id of threadIds) pendingRemovedThreadIds.delete(id)
      }
    }
    await get().refreshAll()
  },

  toggleStarThread: async (threadId, current) => {
    const nextStarred = !current
    const state = get()
    const delta = applyOptimisticStarDelta(state, [threadId], nextStarred)
    set({
      threads: delta.threads,
      visibleThreadIds: delta.visibleThreadIds,
      selectedThread: delta.selectedThread,
      counts: delta.counts
    })
    const res = await window.glassmail.setStarred([threadId], nextStarred)
    if (res && res.ok === false) {
      await get().refreshAll()
      return
    }
    if (delta.missingAnyThread) {
      scheduleCountsReconcile()
    }
    get().pushUndo({
      label: nextStarred ? 'Starred conversation' : 'Removed star',
      undo: async () => {
        const undoDelta = applyOptimisticStarDelta(get(), [threadId], current)
        set({
          threads: undoDelta.threads,
          visibleThreadIds: undoDelta.visibleThreadIds,
          selectedThread: undoDelta.selectedThread,
          counts: undoDelta.counts
        })
        const undoRes = await window.glassmail.setStarred([threadId], current)
        if (undoRes && undoRes.ok === false) {
          await get().refreshAll()
        } else if (get().activeMailbox === 'starred' && current) {
          await get().refreshActiveScope()
        } else if (undoDelta.missingAnyThread) {
          scheduleCountsReconcile()
        }
      }
    })
  },

  toggleReadThread: async (threadId, current) => {
    const nextRead = !current
    const state = get()
    const delta = applyOptimisticReadDelta(state, [threadId], nextRead)
    set({
      threads: delta.threads,
      selectedThread: delta.selectedThread,
      counts: delta.counts,
      accounts: delta.accounts,
      folders: delta.folders
    })
    const res = await window.glassmail.setRead([threadId], nextRead)
    if (res && res.ok === false) {
      await get().refreshAll()
      return
    }
    if (delta.missingAnyThread || delta.touchedCustomFolder) {
      scheduleCountsReconcile(450, {
        includeAccounts: delta.missingAnyThread,
        includeFolders: delta.touchedCustomFolder || delta.missingAnyThread
      })
    }
    get().pushUndo({
      label: nextRead ? 'Marked as read' : 'Marked as unread',
      undo: async () => {
        const undoDelta = applyOptimisticReadDelta(get(), [threadId], current)
        set({
          threads: undoDelta.threads,
          selectedThread: undoDelta.selectedThread,
          counts: undoDelta.counts,
          accounts: undoDelta.accounts,
          folders: undoDelta.folders
        })
        const undoRes = await window.glassmail.setRead([threadId], current)
        if (undoRes && undoRes.ok === false) {
          await get().refreshAll()
        } else if (undoDelta.missingAnyThread || undoDelta.touchedCustomFolder) {
          scheduleCountsReconcile(450, {
            includeAccounts: undoDelta.missingAnyThread,
            includeFolders: undoDelta.touchedCustomFolder || undoDelta.missingAnyThread
          })
        }
      }
    })
  },

  setStarredThreads: async (threadIds, isStarred) => {
    if (!threadIds.length) return
    const state = get()
    const delta = applyOptimisticStarDelta(state, threadIds, isStarred)
    set({
      threads: delta.threads,
      visibleThreadIds: delta.visibleThreadIds,
      selectedThread: delta.selectedThread,
      counts: delta.counts
    })
    const res = await window.glassmail.setStarred(threadIds, isStarred)
    if (res && res.ok === false) {
      await get().refreshAll()
      return
    }
    if (threadIds.length > 1 || delta.missingAnyThread) {
      scheduleCountsReconcile()
    }
    const n = threadIds.length
    get().showToast(
      isStarred
        ? n === 1
          ? 'Starred conversation'
          : `Starred ${n} conversations`
        : n === 1
          ? 'Removed star'
          : `Removed star from ${n} conversations`,
      async () => {
        const undoDelta = applyOptimisticStarDelta(get(), threadIds, !isStarred)
        set({
          threads: undoDelta.threads,
          visibleThreadIds: undoDelta.visibleThreadIds,
          selectedThread: undoDelta.selectedThread,
          counts: undoDelta.counts
        })
        const undoRes = await window.glassmail.setStarred(threadIds, !isStarred)
        if (undoRes && undoRes.ok === false) {
          await get().refreshAll()
        } else if (get().activeMailbox === 'starred' && !isStarred) {
          await get().refreshActiveScope()
        } else {
          scheduleCountsReconcile()
        }
      },
      3000
    )
  },

  setReadThreads: async (threadIds, isRead) => {
    if (!threadIds.length) return
    const state = get()
    const delta = applyOptimisticReadDelta(state, threadIds, isRead)
    set({
      threads: delta.threads,
      selectedThread: delta.selectedThread,
      counts: delta.counts,
      accounts: delta.accounts,
      folders: delta.folders
    })
    const res = await window.glassmail.setRead(threadIds, isRead)
    if (res && res.ok === false) {
      await get().refreshAll()
      return
    }
    if (threadIds.length > 1 || delta.missingAnyThread || delta.touchedCustomFolder) {
      scheduleCountsReconcile(450, {
        includeAccounts: delta.missingAnyThread,
        includeFolders: delta.touchedCustomFolder || delta.missingAnyThread
      })
    }
    const n = threadIds.length
    get().showToast(
      isRead
        ? n === 1
          ? 'Marked as read'
          : `Marked ${n} conversations as read`
        : n === 1
          ? 'Marked as unread'
          : `Marked ${n} conversations as unread`,
      async () => {
        const undoDelta = applyOptimisticReadDelta(get(), threadIds, !isRead)
        set({
          threads: undoDelta.threads,
          selectedThread: undoDelta.selectedThread,
          counts: undoDelta.counts,
          accounts: undoDelta.accounts,
          folders: undoDelta.folders
        })
        const undoRes = await window.glassmail.setRead(threadIds, !isRead)
        if (undoRes && undoRes.ok === false) {
          await get().refreshAll()
        } else {
          scheduleCountsReconcile(450, {
            includeAccounts: undoDelta.missingAnyThread,
            includeFolders: undoDelta.touchedCustomFolder || undoDelta.missingAnyThread
          })
        }
      },
      3000
    )
  },

  markSpam: (threadIds, spam, opts) =>
    get().moveThreadsToFolder(threadIds, spam ? 'junk' : 'inbox', undefined, undefined, { spam, isPopout: opts?.isPopout }),

  moveThreadsToFolder: async (threadIds, role, folderName, targetFolderId, opts) => {
    if (!threadIds.length) return
    const state = get()
    const {
      threads,
      visibleThreadIds,
      selectedThreadId,
      selectedThread,
      folders,
      activeAccountIds,
      activeMailbox,
      activeFolderName,
      recentMovedFolderIds
    } = state
    const sourceFolders = captureThreadFolders(threadIds, threads, selectedThread, activeMailbox, activeFolderName)
    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds)

    // Resolve target folder ID for fast Move-To recency ranking
    let resolvedFolderId = targetFolderId
    if (!resolvedFolderId && !opts) {
      const sampleThread =
        threads.find((t) => threadIds.includes(t.id)) ||
        (selectedThread && threadIds.includes(selectedThread.id) ? selectedThread : null)
      const preferredAccountId = sampleThread?.accountId || (activeAccountIds.length === 1 ? activeAccountIds[0] : undefined)
      const lowerName = (folderName || '').toLowerCase()
      const findMatch = (list: Folder[]): Folder | undefined => {
        if (role === 'custom' && lowerName) {
          return list.find((f) => f.name.toLowerCase() === lowerName || f.path.toLowerCase() === lowerName)
        }
        return list.find((f) => f.role === role)
      }
      const accountScoped = preferredAccountId ? folders.filter((f) => f.accountId === preferredAccountId) : folders
      const match = findMatch(accountScoped) || findMatch(folders)
      if (match) resolvedFolderId = match.id
    }

    if (resolvedFolderId) {
      const nextRecent = [
        resolvedFolderId,
        ...recentMovedFolderIds.filter((id) => id !== resolvedFolderId)
      ].slice(0, MAX_RECENT_MOVED_FOLDERS)
      saveRecentMovedFolderIds(nextRecent)
      set({ recentMovedFolderIds: nextRecent })
    }

    const staysInCurrentView =
      (role === 'custom' &&
        Boolean(activeFolderName) &&
        Boolean(folderName) &&
        activeFolderName!.toLowerCase() === folderName!.toLowerCase()) ||
      (role !== 'custom' && !activeFolderName && activeMailbox === role)
    // A pop-out window goes on showing its conversation, with its new folder
    const shouldOptimisticallyHide = !staysInCurrentView && !opts?.isPopout
    const countDelta = applyOptimisticMoveCountsDelta(state, threadIds, role, folderName)

    if (shouldOptimisticallyHide) {
      for (const id of threadIds) pendingRemovedThreadIds.add(id)
      set((s) => ({
        threads: s.threads.filter((t) => !removedSet.has(t.id)),
        visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        checkedThreadIds: [],
        lastCheckedThreadId: null
      }))
    } else {
      set((s) => ({
        selectedThread:
          opts?.isPopout && s.selectedThread && removedSet.has(s.selectedThread.id)
            ? { ...s.selectedThread, folderRole: role, folderName: defaultFolderNameForRole(role) }
            : s.selectedThread,
        counts: countDelta.counts,
        accounts: countDelta.accounts,
        folders: countDelta.folders,
        checkedThreadIds: [],
        lastCheckedThreadId: null
      }))
    }

    const nextId = shouldOptimisticallyHide
      ? resolveNextThreadAfterRemoval(
          orderedIds,
          selectedThreadId,
          removedSet,
          !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
        )
      : undefined
    const nextSelectPromise =
      nextId !== undefined
        ? nextId
          ? get().selectThread(nextId, { keepComposer: true })
          : get().selectThread(null, { keepHome: false })
        : Promise.resolve()

    const destLabel = folderName || role.charAt(0).toUpperCase() + role.slice(1)
    const offerUndo = (message: string, restore: () => Promise<unknown>): number =>
      get().showToast(message, async () => {
        await restore()
        if (opts?.isPopout) {
          const was = sourceFolders[0]
          set((s) =>
            s.selectedThread && s.selectedThread.id === was?.id
              ? { selectedThread: { ...s.selectedThread, folderRole: was.folderRole, folderName: was.folderName } }
              : s
          )
          return
        }
        await Promise.all([get().refreshActiveScope(), refreshAccountsAndFolders()])
      })
    if (!opts) {
      offerUndo(
        `Moved ${threadIds.length === 1 ? 'conversation' : `${threadIds.length} conversations`} to ${destLabel}`,
        () => restoreThreadFolders(sourceFolders)
      )
    }

    // Who this blocks or allows is known once it is done, and said with the Undo
    const mark = async (spam: boolean): Promise<{ ok: boolean }> => {
      const res = await window.glassmail.markSpam(threadIds, spam)
      if (res.ok && res.change) {
        const { change, moved = [] } = res
        offerUndo(spamNotice(spam, threadIds.length, change.added), () => window.glassmail.undoSpam(moved, change, spam))
      } else {
        get().showToast(res.error || 'That did not work.')
      }
      return res
    }

    try {
      const [moveRes] = await Promise.all([
        opts ? mark(opts.spam) : window.glassmail.moveThreads(threadIds, role, folderName),
        nextSelectPromise
      ])
      if (moveRes && moveRes.ok === false) {
        await get().refreshAll()
      } else {
        scheduleCountsReconcile(450, {
          includeAccounts: countDelta.missingAnyThread,
          includeFolders: countDelta.touchedCustomFolder || countDelta.missingAnyThread
        })
      }
    } finally {
      if (shouldOptimisticallyHide) {
        for (const id of threadIds) pendingRemovedThreadIds.delete(id)
      }
    }
  },

  moveThreadsToAccount: async (threadIds, targetAccountId, role, folderName, targetFolderId) => {
    if (!threadIds.length) return
    const state = get()
    const {
      accounts,
      threads,
      visibleThreadIds,
      selectedThreadId,
      selectedThread,
      activeMailbox,
      activeFolderName,
      recentMovedFolderIds
    } = state
    const sourceSnapshots = captureThreadFolders(threadIds, threads, selectedThread, activeMailbox, activeFolderName)
    const targetAccount = accounts.find((a) => a.id === targetAccountId)
    const destAccountLabel = targetAccount?.name || targetAccount?.email || 'account'
    const destFolderLabel = folderName || role.charAt(0).toUpperCase() + role.slice(1)
    const destDisplay =
      role === 'inbox' && (!folderName || folderName.toLowerCase() === 'inbox')
        ? `${destAccountLabel} · Inbox`
        : `${destAccountLabel} · ${destFolderLabel}`

    const orderedIds = resolveOrderedThreadIds(threads, visibleThreadIds)
    const removedSet = new Set(threadIds)

    get().showToast(
      `Moving ${threadIds.length === 1 ? 'conversation' : `${threadIds.length} conversations`} to ${destDisplay}…`,
      undefined,
      10_000
    )

    const res = await window.glassmail.moveThreadsToAccount(threadIds, targetAccountId, role, folderName)

    if (res.movedThreads > 0) {
      if (targetFolderId) {
        const nextRecent = [
          targetFolderId,
          ...recentMovedFolderIds.filter((id) => id !== targetFolderId)
        ].slice(0, MAX_RECENT_MOVED_FOLDERS)
        saveRecentMovedFolderIds(nextRecent)
        set({ recentMovedFolderIds: nextRecent })
      }
      set((s) => ({
        visibleThreadIds: s.visibleThreadIds.filter((id) => !removedSet.has(id)),
        checkedThreadIds: [],
        lastCheckedThreadId: null
      }))
      await get().refreshAll()
      const nextId = resolveNextThreadAfterRemoval(
        orderedIds,
        selectedThreadId,
        removedSet,
        !state.inboxHomeRequested && shouldAutoSelectTopThread(state)
      )
      if (nextId !== undefined) {
        await (nextId ? get().selectThread(nextId, { keepComposer: true }) : get().selectThread(null, { keepHome: false }))
      }
    }

    const canUndoMove =
      res.ok &&
      res.movedThreads > 0 &&
      sourceSnapshots.some((snap) => Boolean(snap.accountId && snap.accountId !== targetAccountId))

    const undoCrossAccountMove = canUndoMove
      ? async () => {
          const destMailbox: MailboxId = role === 'custom' ? 'inbox' : (role as MailboxId)
          const targetList = await window.glassmail
            .listThreads({
              accountIds: [targetAccountId],
              mailbox: destMailbox,
              category: 'all',
              folderName: role === 'custom' ? folderName : undefined
            })
            .catch(() => [] as ThreadSummary[])

          const usedTargetIds = new Set<string>()
          const groups = new Map<
            string,
            { accountId: string; role: Folder['role']; folderName?: string; ids: string[] }
          >()

          for (const snap of sourceSnapshots) {
            if (!snap.accountId || snap.accountId === targetAccountId) continue
            const matched =
              targetList.find((t) => t.id === snap.id && !usedTargetIds.has(t.id)) ||
              targetList.find(
                (t) =>
                  !usedTargetIds.has(t.id) &&
                  snap.subject !== undefined &&
                  t.subject === snap.subject &&
                  (snap.lastMessageAt === undefined || t.lastMessageAt === snap.lastMessageAt)
              )
            const idToMoveBack = matched?.id || snap.id
            if (matched) usedTargetIds.add(matched.id)
            const key = `${snap.accountId}\0${snap.folderRole}\0${snap.folderName ?? ''}`
            let group = groups.get(key)
            if (!group) {
              group = {
                accountId: snap.accountId,
                role: snap.folderRole,
                folderName: snap.folderName,
                ids: []
              }
              groups.set(key, group)
            }
            group.ids.push(idToMoveBack)
          }

          for (const group of groups.values()) {
            await window.glassmail.moveThreadsToAccount(group.ids, group.accountId, group.role, group.folderName)
          }
          await get().refreshAll()
        }
      : undefined

    if (res.ok) {
      get().showToast(
        `Moved ${res.movedThreads === 1 ? 'conversation' : `${res.movedThreads} conversations`} to ${destDisplay}`,
        undoCrossAccountMove,
        5000
      )
    } else if (res.movedThreads > 0 && res.error) {
      get().showToast(
        `Moved ${res.movedThreads} of ${threadIds.length} to ${destDisplay} — ${res.error}`,
        undefined,
        6000
      )
    } else {
      get().showToast(res.error || `Could not move to ${destDisplay}`, undefined, 5000)
    }
  },

  // ---- Sidebar tree expand state & Move-To popover ----
  toggleAccountExpanded: (accountId) => {
    set((s) => {
      const expandedAccountIds = { ...s.expandedAccountIds, [accountId]: !s.expandedAccountIds[accountId] }
      saveSidebarTreeState({
        expandedAccountIds,
        expandedFolderIds: s.expandedFolderIds,
        showHiddenFoldersByAccount: s.showHiddenFoldersByAccount
      })
      return { expandedAccountIds }
    })
  },

  setAccountExpanded: (accountId, expanded) => {
    set((s) => {
      if (s.expandedAccountIds[accountId] === expanded) return s
      const expandedAccountIds = { ...s.expandedAccountIds, [accountId]: expanded }
      saveSidebarTreeState({
        expandedAccountIds,
        expandedFolderIds: s.expandedFolderIds,
        showHiddenFoldersByAccount: s.showHiddenFoldersByAccount
      })
      return { expandedAccountIds }
    })
  },

  toggleFolderExpanded: (folderId) => {
    set((s) => {
      const expandedFolderIds = { ...s.expandedFolderIds, [folderId]: !s.expandedFolderIds[folderId] }
      saveSidebarTreeState({
        expandedAccountIds: s.expandedAccountIds,
        expandedFolderIds,
        showHiddenFoldersByAccount: s.showHiddenFoldersByAccount
      })
      return { expandedFolderIds }
    })
  },

  setFolderExpanded: (folderId, expanded) => {
    set((s) => {
      if (s.expandedFolderIds[folderId] === expanded) return s
      const expandedFolderIds = { ...s.expandedFolderIds, [folderId]: expanded }
      saveSidebarTreeState({
        expandedAccountIds: s.expandedAccountIds,
        expandedFolderIds,
        showHiddenFoldersByAccount: s.showHiddenFoldersByAccount
      })
      return { expandedFolderIds }
    })
  },

  toggleShowHiddenFolders: (accountId) => {
    set((s) => {
      const showHiddenFoldersByAccount = {
        ...s.showHiddenFoldersByAccount,
        [accountId]: !s.showHiddenFoldersByAccount[accountId]
      }
      saveSidebarTreeState({
        expandedAccountIds: s.expandedAccountIds,
        expandedFolderIds: s.expandedFolderIds,
        showHiddenFoldersByAccount
      })
      return { showHiddenFoldersByAccount }
    })
  },

  openMoveToPopover: (threadIds, accountId, anchor) => {
    if (!threadIds.length) return
    set({ moveToPopover: { open: true, threadIds, accountId, anchor } })
  },

  closeMoveToPopover: () => set({ moveToPopover: null }),

  // ---- Folder CRUD & Preferences ----
  createFolder: async (input) => {
    const res = await window.glassmail.createFolder(input)
    if (res.ok) {
      await get().refreshAll()
      const label = res.folder?.name || input.name.trim()
      get().showToast(`Created folder "${label}"`, undefined, 3000)
    } else {
      get().showToast(res.error || 'Could not create folder', undefined, 4000)
    }
    return res
  },

  renameFolder: async (input) => {
    const prevFolder = get().folders.find((f) => f.id === input.folderId)
    const res = await window.glassmail.renameFolder(input)
    if (res.ok) {
      const { activeFolderName } = get()
      if (activeFolderName && prevFolder && res.folder) {
        const lowerActive = activeFolderName.toLowerCase()
        const lowerPrevName = prevFolder.name.toLowerCase()
        const lowerPrevPath = prevFolder.path.toLowerCase()
        const delim = prevFolder.delimiter || '/'
        if (lowerActive === lowerPrevName || lowerActive === lowerPrevPath) {
          set({ activeFolderName: res.folder.name })
        } else if (lowerActive.startsWith(`${lowerPrevName}/`)) {
          set({ activeFolderName: `${res.folder.name}${activeFolderName.slice(prevFolder.name.length)}` })
        } else if (lowerActive.startsWith(`${lowerPrevPath}${delim.toLowerCase()}`)) {
          set({ activeFolderName: `${res.folder.path}${activeFolderName.slice(prevFolder.path.length)}` })
        }
      }
      await get().refreshAll()
      get().showToast(`Renamed folder to "${input.newName.trim()}"`, undefined, 3000)
    } else {
      get().showToast(res.error || 'Could not rename folder', undefined, 4000)
    }
    return res
  },

  deleteFolder: async (input) => {
    const prevFolder = get().folders.find((f) => f.id === input.folderId)
    const res = await window.glassmail.deleteFolder(input)
    if (res.ok) {
      // Remove deleted folder from recents
      const nextRecent = get().recentMovedFolderIds.filter((id) => id !== input.folderId)
      if (nextRecent.length !== get().recentMovedFolderIds.length) {
        saveRecentMovedFolderIds(nextRecent)
        set({ recentMovedFolderIds: nextRecent })
      }

      // If currently viewing the deleted folder (or a deleted descendant), navigate back to Inbox
      const { activeFolderName } = get()
      if (activeFolderName && prevFolder) {
        const lowerActive = activeFolderName.toLowerCase()
        const lowerPrevName = prevFolder.name.toLowerCase()
        const lowerPrevPath = prevFolder.path.toLowerCase()
        const delim = (prevFolder.delimiter || '/').toLowerCase()
        const matchesDeleted =
          lowerActive === lowerPrevName ||
          lowerActive === lowerPrevPath ||
          (input.deleteChildren !== false &&
            (lowerActive.startsWith(`${lowerPrevName}/`) || lowerActive.startsWith(`${lowerPrevPath}${delim}`)))
        if (matchesDeleted) {
          set({
            activeView: 'mail',
            activeMailbox: 'inbox',
            activeFolderName: null,
            visibleThreadIds: [],
            selectedThreadId: null,
            selectedThread: null,
            inboxHomeRequested: false,
            selectionIsAutoDefault: false,
            checkedThreadIds: [],
            lastCheckedThreadId: null
          })
        }
      }

      await get().refreshAll()
      const folderLabel = prevFolder?.name || 'folder'
      const pausedRules = res.disabledRuleNames || []
      const pausedSuffix =
        pausedRules.length > 0
          ? ` — paused Autopilot rule${pausedRules.length === 1 ? '' : 's'}: ${pausedRules.join(', ')}`
          : ''
      get().showToast(`Deleted "${folderLabel}"${pausedSuffix}`, undefined, pausedRules.length > 0 ? 6000 : 3500)
    } else {
      get().showToast(res.error || 'Could not delete folder', undefined, 4000)
    }
    return res
  },

  moveFolder: async (input) => {
    const res = await window.glassmail.moveFolder(input)
    if (res.ok) {
      await get().refreshAll()
      const movedName = res.folder?.name || 'folder'
      get().showToast(`Moved "${movedName}"`)
    } else {
      get().showToast(res.error || 'Could not move folder', undefined, 4500)
    }
    return res
  },

  reorderFolders: async (accountId, orderedFolderIds) => {
    const orderMap = new Map<string, number>()
    orderedFolderIds.forEach((id, idx) => orderMap.set(id, idx + 1))
    set((s) => ({
      folders: s.folders.map((f) =>
        f.accountId === accountId && orderMap.has(f.id)
          ? { ...f, sortOrder: orderMap.get(f.id)! }
          : f
      )
    }))
    const res = await window.glassmail.reorderFolders(accountId, orderedFolderIds)
    if (!res.ok) {
      await get().refreshAll()
    }
    return res
  },

  getFolderDeletePreview: async (folderId) => {
    return window.glassmail.getFolderDeletePreview(folderId)
  },

  updateFolderPrefs: async (input) => {
    const prevFolders = get().folders
    const { folderId, ...prefs } = input
    // Optimistically update the folder in store
    set({
      folders: prevFolders.map((f) => {
        if (f.id !== folderId) return f
        const next: Folder = { ...f }
        if (prefs.color !== undefined) next.color = prefs.color
        if (prefs.icon !== undefined) next.icon = prefs.icon
        if (prefs.isPinned !== undefined) next.isPinned = prefs.isPinned
        if (prefs.isHidden !== undefined) next.isHidden = prefs.isHidden
        if (prefs.muteBadge !== undefined) next.muteBadge = prefs.muteBadge
        if (prefs.sortOrder !== undefined) next.sortOrder = prefs.sortOrder
        if (prefs.syncEnabled !== undefined) next.syncEnabled = prefs.syncEnabled
        return next
      })
    })
    const res = await window.glassmail.updateFolderPrefs(input)
    if (res.ok) {
      if (res.folder) {
        set((s) => ({
          folders: s.folders.map((f) => (f.id === folderId ? res.folder! : f))
        }))
      }
      await get().refreshAll()
    } else {
      set({ folders: prevFolders })
      get().showToast(res.error || 'Could not update folder preferences', undefined, 4000)
    }
    return res
  },

  syncSingleFolder: async (accountId, folderPath) => {
    set({ isSyncing: true })
    try {
      const res = await window.glassmail.syncSingleFolder(accountId, folderPath)
      await get().refreshAll()
      const folder = get().folders.find(
        (f) =>
          f.accountId === accountId &&
          (f.path.toLowerCase() === folderPath.toLowerCase() || f.name.toLowerCase() === folderPath.toLowerCase())
      )
      const label = folder?.name || folderPath
      if (res.ok) {
        const suffix = res.synced > 0 ? ` (${res.synced} updated)` : ''
        get().showToast(`Synced "${label}"${suffix}`, undefined, 3000)
      } else {
        get().showToast(`Could not sync "${label}"`, undefined, 4000)
      }
      return res
    } finally {
      set({ isSyncing: false })
    }
  },

  markFolderRead: async ({ mailbox, accountIds, folderName, label }) => {
    const list = await window.glassmail.listThreads({
      accountIds: accountIds && accountIds.length > 0 ? accountIds : undefined,
      mailbox,
      category: 'all',
      folderName
    })
    const unreadIds = list.filter((t) => !t.isRead).map((t) => t.id)
    if (unreadIds.length === 0) {
      get().showToast(`${label} is already all read`, undefined, 2500)
      return
    }
    await window.glassmail.setRead(unreadIds, true)
    await get().refreshAll()
    get().showToast(
      `Marked ${unreadIds.length} email${unreadIds.length === 1 ? '' : 's'} in ${label} as read`,
      async () => {
        await window.glassmail.setRead(unreadIds, false)
        await get().refreshAll()
      },
      5000
    )
  },

  loadThreadAiMetaBatch: async (threadIds) => {
    const uniqueIds = Array.from(new Set(threadIds.filter(Boolean)))
    if (uniqueIds.length === 0) return
    try {
      const batch = await window.glassmail.getThreadAiMetaBatch(uniqueIds)
      if (batch && Object.keys(batch).length > 0) {
        set((s) => ({ threadAiMeta: mergeThreadAiMeta(s.threadAiMeta, batch) }))
      }
    } catch {
      // Ignore batch metadata fetch errors to keep thread list responsive
    }
  },

  reclassifyThread: async (threadId) => {
    const meta = await window.glassmail.reclassifyThread(threadId)
    if (meta) {
      set((s) => ({ threadAiMeta: mergeThreadAiMeta(s.threadAiMeta, { [threadId]: meta }) }))
    }
    return meta
  },

  dismissPreDraft: async (threadId) => {
    set((s) => ({
      preDrafts: s.preDrafts.filter((p) => p.threadId !== threadId)
    }))
    await window.glassmail.dismissPreDraft(threadId)
    const preDrafts = await window.glassmail.listPreDrafts()
    set({ preDrafts })
  },

  createCalendarEventFromImplicit: async (accountId, event, threadId) => {
    const res = await window.glassmail.createCalendarEventFromImplicit({
      accountId,
      threadId,
      event
    })
    if (res.ok) {
      await get().refreshTodayEvents()
      get().showToast(`Added "${event.title}" to Calendar`, undefined, 3000)
    } else {
      get().showToast(res.error || 'Could not add event to Calendar', undefined, 4000)
    }
    return res
  },

  refreshHabits: async () => {
    const [habitSuggestions, senderProfiles] = await Promise.all([
      window.glassmail.listHabitSuggestions('pending'),
      window.glassmail.listSenderProfiles(40)
    ])
    const patch = buildChangedPatch(get(), { habitSuggestions, senderProfiles })
    if (patch) set(patch)
  },

  acceptHabitSuggestion: async (id) => {
    const res = await window.glassmail.acceptHabitSuggestion(id)
    if (get().activeHabitToast?.id === id) {
      set({ activeHabitToast: null })
    }
    const [autopilotRules] = await Promise.all([
      window.glassmail.listAutopilotRules(),
      get().refreshHabits()
    ])
    set({ autopilotRules })
    if (res.ok) {
      get().showToast('Rule enabled in Autopilot', undefined, 3500)
    } else if (res.error) {
      get().showToast(res.error, undefined, 4000)
    }
  },

  dismissHabitSuggestion: async (id) => {
    await window.glassmail.dismissHabitSuggestion(id)
    if (get().activeHabitToast?.id === id) {
      set({ activeHabitToast: null })
    }
    await get().refreshHabits()
  },

  setSenderPreference: async (senderEmail, preference) => {
    await window.glassmail.setSenderPreference(senderEmail, preference, true)
    await get().refreshHabits()
  },

  undoAutopilotLog: async (logId, pauseRule = false) => {
    const res = await window.glassmail.undoAutopilotLog(logId, pauseRule)
    await get().refreshAll()
    if (res.ok) {
      get().showToast(pauseRule ? 'Restored to Inbox — rule paused' : 'Restored to Inbox', undefined, 3500)
    } else if (res.error) {
      get().showToast(res.error, undefined, 4000)
    }
  },

  setActiveHabitToast: (suggestion) => set({ activeHabitToast: suggestion }),

  setSidebarVisible: (v) => set({ sidebarVisible: v }),
  setAssistantOpen: (v) => set({ assistantOpen: v }),
  toggleAssistant: () => set((s) => ({ assistantOpen: !s.assistantOpen })),
  askAssistantPrompt: (prompt, askedAbout) =>
    set({ assistantOpen: true, assistantDraftPrompt: prompt, assistantDraftAskedAbout: askedAbout ?? null }),
  clearAssistantDraftPrompt: () => set({ assistantDraftPrompt: null, assistantDraftAskedAbout: null }),
  openAutopilotWithPrompt: (prompt) => set({ activeView: 'autopilot', autopilotDraftPrompt: prompt }),
  clearAutopilotDraftPrompt: () => set({ autopilotDraftPrompt: null }),
  requestSummarizeThread: async (threadId) => {
    set({ activeView: 'mail', pendingSummarizeThreadId: threadId })
    await get().selectThread(threadId)
  },
  clearPendingSummarize: () => set({ pendingSummarizeThreadId: null }),
  requestDraftReply: async (threadId) => {
    set({ activeView: 'mail', pendingDraftThreadId: threadId })
    await get().selectThread(threadId)
  },
  clearPendingDraft: () => set({ pendingDraftThreadId: null }),
  createReminder: async (payload) => {
    await window.glassmail.createReminder(payload)
    await get().refreshAll()
    get().showToast(`Reminder set: ${payload.title}`, undefined, 3000)
  },
  completeReminder: async (id) => {
    const snapshot = get().reminders.find((r) => r.id === id)
    await window.glassmail.completeReminder(id)
    await get().refreshAll()
    get().showToast(
      'Reminder completed',
      snapshot
        ? async () => {
            await window.glassmail.createReminder({
              accountId: snapshot.accountId,
              threadId: snapshot.threadId,
              threadSubject: snapshot.threadSubject,
              threadSender: snapshot.threadSender,
              title: snapshot.title,
              note: snapshot.note,
              dueAt: snapshot.dueAt,
              onlyIfNoReply: snapshot.onlyIfNoReply
            })
            await get().refreshAll()
          }
        : undefined,
      5000
    )
  },
  deleteReminder: async (id) => {
    const snapshot = get().reminders.find((r) => r.id === id)
    await window.glassmail.deleteReminder(id)
    await get().refreshAll()
    get().showToast(
      'Reminder deleted',
      snapshot
        ? async () => {
            await window.glassmail.createReminder({
              accountId: snapshot.accountId,
              threadId: snapshot.threadId,
              threadSubject: snapshot.threadSubject,
              threadSender: snapshot.threadSender,
              title: snapshot.title,
              note: snapshot.note,
              dueAt: snapshot.dueAt,
              onlyIfNoReply: snapshot.onlyIfNoReply
            })
            await get().refreshAll()
          }
        : undefined,
      5000
    )
  },
  cancelScheduledEmail: async (id, opts) => {
    const scheduled = get().scheduledEmails.find((s) => s.id === id)
    const cancelled = await window.glassmail.cancelScheduledEmail(id)
    if (!cancelled.ok) {
      get().showToast(cancelled.error || 'Could not cancel this message.')
      // The list it was cancelled from can be out of date
      await get().refreshAll()
      return
    }

    if (scheduled) {
      const holdBatchIds = cancelled.schedulingHoldBatchIds || []
      const message = {
        accountId: scheduled.accountId,
        to: scheduled.to,
        cc: scheduled.cc,
        bcc: scheduled.bcc,
        subject: scheduled.subject,
        bodyHtml: scheduled.bodyHtml,
        bodyText: scheduled.bodyText,
        threadId: scheduled.replyToThreadId,
        replyToMessageId: scheduled.replyToMessageId,
        attachments: scheduled.attachments,
        ...(holdBatchIds.length > 0 ? { schedulingHoldBatchIds: holdBatchIds } : {})
      }
      // Still restore into composer even if the draft save fails
      const saved = await window.glassmail.saveDraft(message).catch(() => ({ ok: false as const, draftThreadId: undefined, draftRemoteId: undefined }))

      const openInComposer = opts?.openInComposer !== false || !saved.ok
      if (openInComposer) {
        get().openComposer({
          mode: scheduled.replyToThreadId ? 'reply' : 'new',
          accountId: scheduled.accountId,
          to: scheduled.to.join(', '),
          cc: scheduled.cc.join(', '),
          bcc: scheduled.bcc.join(', '),
          subject: scheduled.subject,
          body: scheduled.bodyText,
          bodyHtml: scheduled.bodyHtml,
          replyToThreadId: scheduled.replyToThreadId,
          replyToMessageId: scheduled.replyToMessageId,
          attachments: scheduled.attachments,
          draftThreadId: saved.draftThreadId,
          draftRemoteId: saved.draftRemoteId,
          ...(!saved.ok && holdBatchIds.length > 0
            ? { restoredHoldBatches: holdBatchIds.map((hid) => ({ id: hid, count: 1 })) }
            : {})
        })
      }

      const restoredSessionId = openInComposer ? get().composer.sessionId : undefined
      get().showToast(
        openInComposer ? 'Scheduled send cancelled — opened in Composer' : 'Scheduled send cancelled — saved to Drafts',
        async () => {
          await window.glassmail.sendEmail({ ...message, scheduleAt: scheduled.sendAt })
          if (restoredSessionId !== undefined && get().composer.sessionId === restoredSessionId) {
            get().closeComposer()
          }
          await get().refreshAll()
        },
        5000
      )
    }

    await get().refreshAll()
  },
  setDefaultSendingAccount: async (accountId) => {
    const settings = get().settings
    if (!settings) return
    await get().saveSettings({
      ...settings,
      defaultSendingAccountId: accountId || undefined
    })
  },
  openCalendarCreate: (draft) => set({ activeView: 'calendar', pendingCalendarDraft: draft || {} }),
  clearCalendarDraft: () => set({ pendingCalendarDraft: null }),
  openCalendarEvent: (eventId, startAt) =>
    set({ activeView: 'calendar', pendingCalendarEvent: { eventId, startAt } }),
  clearPendingCalendarEvent: () => set({ pendingCalendarEvent: null }),
  queueCalendarEventDelete: ({ eventIds, label, onlyThisDate, delayMs = 5000, onCommitted }) => {
    const uniqueIds = Array.from(new Set(eventIds.filter(Boolean)))
    if (uniqueIds.length === 0) return

    void (async () => {
      if (typeof window !== 'undefined' && typeof window.glassmail?.confirmCalendarDelete === 'function') {
        try {
          const confirmRes = await window.glassmail.confirmCalendarDelete(uniqueIds, onlyThisDate)
          if (!confirmRes.ok) return
        } catch {
          return
        }
      }

      if (typeof window !== 'undefined' && !beforeUnloadCalendarHooked) {
        beforeUnloadCalendarHooked = true
        window.addEventListener('beforeunload', () => {
          void useAppStore.getState().flushPendingCalendarDeletes()
        })
      }

      const jobId = nextCalendarDeleteJobId++
      set((s) => ({
        pendingDeletedCalendarEventIds: Array.from(new Set([...s.pendingDeletedCalendarEventIds, ...uniqueIds]))
      }))

      const removeHiddenIds = () => {
        const idSet = new Set(uniqueIds)
        set((s) => ({
          pendingDeletedCalendarEventIds: s.pendingDeletedCalendarEventIds.filter((id) => !idSet.has(id))
        }))
      }

      const job: PendingCalendarDeleteJob = {
        id: jobId,
        eventIds: uniqueIds,
        timerId: null,
        undoId: null,
        settled: false,
        commit: async () => {
          if (job.settled) return
          job.settled = true
          if (job.timerId !== null) {
            window.clearTimeout(job.timerId)
            job.timerId = null
          }
          if (job.undoId !== null) {
            get().removeUndo(job.undoId)
            job.undoId = null
          }
          pendingCalendarDeletes.delete(jobId)

          let firstError: string | undefined
          for (const id of uniqueIds) {
            try {
              const res = await window.glassmail.deleteCalendarEvent(id, onlyThisDate)
              if (!res.ok && !firstError) {
                firstError = res.error || 'Could not delete event'
              }
            } catch (err) {
              if (!firstError) {
                firstError = err instanceof Error ? err.message : 'Could not delete event'
              }
            }
          }
          removeHiddenIds()
          await get().refreshTodayEvents()
          if (onCommitted) await onCommitted()
          if (firstError) {
            get().showToast(firstError, undefined, 4500)
          }
        }
      }

      pendingCalendarDeletes.set(jobId, job)

      if (delayMs <= 0) {
        void job.commit()
        return
      }

      job.timerId = window.setTimeout(() => {
        void job.commit()
      }, delayMs)

      job.undoId = get().showToast(
        label,
        async () => {
          if (job.settled) return
          job.settled = true
          if (job.timerId !== null) {
            window.clearTimeout(job.timerId)
            job.timerId = null
          }
          job.undoId = null
          pendingCalendarDeletes.delete(jobId)
          removeHiddenIds()
          await get().refreshTodayEvents()
          if (onCommitted) await onCommitted()
          get().showToast('Event restored', undefined, 2500)
        },
        delayMs,
        { expiresAt: Date.now() + delayMs, selfToast: true }
      )
    })()
  },
  flushPendingCalendarDeletes: async () => {
    const jobs = Array.from(pendingCalendarDeletes.values())
    if (jobs.length === 0) return
    await Promise.all(jobs.map((job) => job.commit()))
  },
  setCommandPaletteOpen: (v) => set({ commandPaletteOpen: v }),
  setShortcutHelpOpen: (v) => set({ shortcutHelpOpen: v }),
  openConfirm: (dialog) => set({ confirmDialog: dialog }),
  closeConfirm: () => set({ confirmDialog: null }),
  openSettings: (tab = 'accounts', section = null, editAccountId = null) => {
    if (section === 'add' || editAccountId) {
      useAddAccountDraft.getState().clearConnectionResult()
    }
    set({
      settingsOpen: true,
      settingsInitialTab: tab,
      settingsInitialSection: section,
      settingsEditAccountId: editAccountId
    })
  },
  closeSettings: () => {
    const draft = useAddAccountDraft.getState()
    if (draft.connectionResult && !draft.holdWelcome) {
      draft.clearConnectionResult()
    }
    set({ settingsOpen: false, settingsInitialSection: null, settingsEditAccountId: null })
  },

  openComposer: (partial) => {
    const sendKey = partial?.accountId && partial.draftRemoteId ? draftSendKey(partial.accountId, partial.draftRemoteId) : ''
    const sending = get().draftSends[sendKey]
    if (sending) {
      // Edited while on its way, the same message could go out twice
      const job = Array.from(pendingUndoSends.values()).find((j) => j.draftKey === sendKey)
      if (sending === 'sending' || !job) {
        get().showToast('This draft is already being sent', undefined, 3000)
        return
      }
      void job.undo()
      if (job.draftRestore) return
    }
    const current = get().composer
    if (current.open) {
      // Asked for while one is being written, a new message is another one, not that one again
      const another =
        !current.minimized && current.mode === 'new' && !partial?.draftThreadId && !partial?.draftRemoteId
      if (!another && isSameComposerDraft(current, partial)) {
        set((s) => ({
          composer: { ...s.composer, minimized: false, popout: partial?.popout ?? s.composer.popout }
        }))
        return
      }
      const flushed = activeComposerFlush?.()
      if (flushed?.saved) {
        get().showToast(`${current.minimized ? 'Minimized draft' : 'Draft'} saved to Drafts`, undefined, 3500)
      }
    }
    const { accounts, activeAccountIds, activeWorkspaceId, workspaces, settings } = get()
    const defaultAccId = resolveDefaultSendingAccountId({
      explicitAccountId: partial?.accountId,
      activeAccountIds,
      activeWorkspaceId,
      workspaces,
      accounts,
      defaultSendingAccountId: settings?.defaultSendingAccountId
    })
    set({
      composer: {
        open: true,
        minimized: false,
        popout: partial?.popout,
        sessionId: nextComposerSessionId++,
        mode: partial?.mode || 'new',
        accountId: defaultAccId,
        to: partial?.to || '',
        cc: partial?.cc || '',
        bcc: partial?.bcc || '',
        subject: partial?.subject || '',
        body: partial?.body || '',
        bodyHtml: partial?.bodyHtml,
        replyToThreadId: partial?.replyToThreadId,
        replyToMessageId: partial?.replyToMessageId,
        draftThreadId: partial?.draftThreadId,
        draftRemoteId: partial?.draftRemoteId,
        attachments: partial?.attachments || [],
        quotedMessage: partial?.quotedMessage,
        restoredQuotedHtml: partial?.restoredQuotedHtml,
        restoredHoldBatches: partial?.restoredHoldBatches
      }
    })
  },

  minimizeComposer: () =>
    set((s) => ({
      composer: s.composer.open ? { ...s.composer, minimized: true } : s.composer
    })),

  setComposerPopout: (popout) => set((s) => ({ composer: { ...s.composer, popout } })),

  restoreComposer: () =>
    set((s) => ({
      composer: s.composer.open ? { ...s.composer, minimized: false } : s.composer
    })),

  closeComposer: () =>
    set((s) => ({
      composer: { ...s.composer, open: false, minimized: false }
    })),

  pushUndo: (item) => {
    const id = Date.now() + Math.random()
    const now = Date.now()
    set((s) => ({
      undoStack: [
        ...s.undoStack.filter((u) => !u.expiresAt || u.expiresAt > now).slice(-14),
        { ...item, id }
      ]
    }))
    return id
  },

  removeUndo: (id) => {
    set((s) => ({
      undoStack: s.undoStack.filter((u) => u.id !== id)
    }))
  },

  performUndo: async () => {
    const { toast, undoStack } = get()
    const now = Date.now()

    // 1. Prioritize an active undoable toast (e.g. Undo Send countdown or just-deleted email)
    if (toast?.undo) {
      const fn = toast.undo
      const label = toast.message
      const undoId = toast.undoId
      const matching = undoId !== undefined ? undoStack.find((u) => u.id === undoId) : undefined
      if (undoId !== undefined) {
        get().removeUndo(undoId)
      }
      get().clearToast()
      await fn()
      if (!matching?.selfToast) {
        get().showToast(`Undone: ${label}`, undefined, 2500)
      }
      return true
    }

    // 2. Otherwise pop the most recent non-expired undoable action from the stack
    const valid = undoStack.filter((u) => !u.expiresAt || u.expiresAt > now)
    if (valid.length === 0) {
      if (undoStack.length > 0) set({ undoStack: [] })
      return false
    }
    const latest = valid[valid.length - 1]
    set({ undoStack: valid.slice(0, -1) })
    await latest.undo()
    if (!latest.selfToast) {
      get().showToast(`Undone: ${latest.label}`, undefined, 2500)
    }
    return true
  },

  showToast: (message, undo, durationMs = 5000, opts) => {
    if (toastTimer) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    const id = Date.now() + Math.random()
    const undoId =
      undo && !opts?.actionLabel
        ? get().pushUndo({
            label: message,
            undo,
            expiresAt: opts?.expiresAt,
            selfToast: opts?.selfToast
          })
        : undefined
    set({ toast: { id, message, undo, undoId, actionLabel: opts?.actionLabel, durationMs } })
    toastTimer = window.setTimeout(() => {
      if (get().toast?.id === id) {
        set({ toast: null })
      }
      toastTimer = null
    }, durationMs)
    return undoId ?? id
  },

  clearToast: () => {
    if (toastTimer) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    set({ toast: null })
  },

  queueSendWithUndo: (payload, draftRestore, delaySeconds, autosaveKey) => {
    const ms = Math.max(0, delaySeconds) * 1000
    const jobId = nextUndoSendJobId++
    const queuedAt = Date.now()
    const releaseAutosave = holdAutosave(autosaveKey)
    const draftKey = payload.draftRemoteId ? draftSendKey(payload.accountId, payload.draftRemoteId) : null
    const markDraft = (state: 'waiting' | 'sending' | null): void => {
      if (!draftKey) return
      set((s) => {
        const draftSends = { ...s.draftSends }
        if (state) draftSends[draftKey] = state
        else delete draftSends[draftKey]
        return { draftSends }
      })
    }

    if (!beforeUnloadUndoSendHooked && typeof window !== 'undefined') {
      beforeUnloadUndoSendHooked = true
      window.addEventListener('beforeunload', () => {
        void useAppStore.getState().flushPendingUndoSends()
      })
    }

    // Ends the wait, once: after this the message is either sent or cancelled
    const settle = (): boolean => {
      if (job.settled) return false
      job.settled = true
      if (job.timerId !== null) {
        window.clearTimeout(job.timerId)
        job.timerId = null
      }
      if (job.undoId !== null) {
        get().removeUndo(job.undoId)
        job.undoId = null
      }
      pendingUndoSends.delete(jobId)
      return true
    }

    const job: PendingUndoSendJob = {
      id: jobId,
      timerId: null,
      undoId: null,
      settled: false,
      draftKey,
      draftRestore,
      undo: async () => {
        if (!settle()) return
        markDraft(null)
        releaseAutosave()
        if (draftRestore) get().openComposer(draftRestore)
        get().showToast(
          draftRestore ? 'Send cancelled — draft restored' : 'Send cancelled. The draft is still in Drafts.',
          undefined,
          3000
        )
      },
      flush: async () => {
        if (!settle()) return
        markDraft('sending')

        const res = await window.glassmail
          .sendEmail(payload)
          .catch((err: unknown) => ({ ok: false, maybeSent: false, error: err instanceof Error ? err.message : String(err) }))
        if (res.ok && autosaveKey) {
          // A message begun since then shares the autosave of the one that was sent; that text stays
          const saved = await window.glassmail.getComposerAutosave?.(autosaveKey).catch(() => null)
          if (!saved || saved.updatedAt <= queuedAt) {
            clearConfirmedAutosaveQuote(autosaveKey)
            await window.glassmail.deleteComposerAutosave?.(autosaveKey).catch(() => undefined)
          }
        }
        releaseAutosave()
        if (res.ok) {
          // The draft counts as being sent until the refreshed list no longer has it
          await get().refreshAll().finally(() => markDraft(null))
          get().showToast('Message sent', undefined, 3000)
          return
        }
        markDraft(null)

        if (!draftRestore) {
          get().showToast(
            res.maybeSent ? res.error! : `Your message was not sent and is still in Drafts. ${res.error || ''}`.trim(),
            undefined,
            20_000
          )
          return
        }

        // Never clobber an active non-minimized dirty Composer if a background send fails
        const activeComposer = get().composer
        const hasActiveDirtyComposer =
          activeComposer.open &&
          !activeComposer.minimized &&
          (activeComposerDirtyCheck
            ? activeComposerDirtyCheck()
            : Boolean(
                activeComposer.body.trim() ||
                  activeComposer.bodyHtml?.trim() ||
                  activeComposer.subject.trim() ||
                  activeComposer.to.trim() ||
                  (activeComposer.attachments && activeComposer.attachments.length > 0)
              ))

        if (hasActiveDirtyComposer) {
          const saved = await window.glassmail.saveDraft(payload).catch(() => ({ ok: false as const, draftThreadId: undefined }))
          await get().refreshAll()
          const outcome = res.maybeSent ? res.error : `Your message was not sent${saved.ok ? ' and is in Drafts' : ''}.`
          const detail = res.maybeSent ? (saved.ok ? 'A copy is in Drafts.' : '') : res.error || ''
          if (!saved.ok) {
            // Nothing else holds the text now, so it stays within reach until it is opened
            get().showToast(
              `${outcome} ${detail}`.trim(),
              async () => {
                get().openComposer(draftRestore)
              },
              600_000,
              { actionLabel: 'Open message', selfToast: true }
            )
            return
          }
          get().showToast(
            `${outcome} ${detail}`.trim(),
            async () => {
              get().setActiveView('mail')
              await get().setActiveMailbox('drafts')
              if (saved.draftThreadId) {
                await get().selectThread(saved.draftThreadId)
              }
            },
            20_000,
            { actionLabel: 'Open Draft', selfToast: true }
          )
        } else {
          get().openComposer(draftRestore)
          get().showToast(
            res.maybeSent ? res.error! : `Your message was not sent. ${res.error || ''}`.trim(),
            undefined,
            20_000
          )
        }
      }
    }

    pendingUndoSends.set(jobId, job)
    markDraft('waiting')

    if (ms === 0) {
      void job.flush()
      return
    }

    // Independent timer per send so rapid-fire sending of multiple emails/drafts never cancels earlier sends
    job.timerId = window.setTimeout(() => {
      void job.flush()
    }, ms)

    job.undoId = get().showToast(
      `Sending message…`,
      job.undo,
      ms,
      { expiresAt: Date.now() + ms, selfToast: true }
    )
  },

  cancelDraftSend: (key) => {
    void Array.from(pendingUndoSends.values())
      .find((job) => job.draftKey === key)
      ?.undo()
  },

  flushPendingUndoSends: async () => {
    const jobs = Array.from(pendingUndoSends.values())
    if (jobs.length === 0) return
    await Promise.all(jobs.map((job) => job.flush()))
  },

  scheduleDeferredHoldRelease: (batchIds, delayMs = 6500) => {
    const ids = Array.from(new Set(batchIds.map((id) => id.trim()).filter(Boolean)))
    if (ids.length === 0) return () => undefined

    if (!beforeUnloadHoldReleaseHooked && typeof window !== 'undefined') {
      beforeUnloadHoldReleaseHooked = true
      window.addEventListener('beforeunload', () => {
        void useAppStore.getState().flushPendingHoldReleases()
      })
    }

    const jobId = nextHoldReleaseJobId++
    const settle = (): boolean => {
      if (job.settled) return false
      job.settled = true
      if (job.timerId !== null) {
        window.clearTimeout(job.timerId)
        job.timerId = null
      }
      pendingHoldReleases.delete(jobId)
      return true
    }

    const job: PendingHoldReleaseJob = {
      id: jobId,
      batchIds: ids,
      timerId: null,
      settled: false,
      flush: async () => {
        if (!settle()) return
        await Promise.allSettled(ids.map((id) => window.glassmail.releaseSchedulingHolds?.(id)))
      },
      cancel: () => {
        settle()
      }
    }

    pendingHoldReleases.set(jobId, job)
    if (delayMs <= 0) {
      void job.flush()
    } else {
      job.timerId = window.setTimeout(() => {
        void job.flush()
      }, delayMs)
    }
    return job.cancel
  },

  flushPendingHoldReleases: async () => {
    const jobs = Array.from(pendingHoldReleases.values())
    if (jobs.length === 0) return
    await Promise.all(jobs.map((job) => job.flush()))
  },

  retryFailedRemoteMutation: async (id) => {
    await window.glassmail.retryRemoteMutation?.(id)
    await get().refreshAll()
  },

  dismissFailedRemoteMutation: async (id) => {
    await window.glassmail.dismissRemoteMutation?.(id)
    await get().refreshAll()
  },

  triggerSync: async () => {
    set({ isSyncing: true })
    try {
      const res = (await window.glassmail.syncAll()) as { ok: boolean; error?: string } | undefined
      if (res && res.ok === false && res.error) {
        get().showToast(res.error, undefined, 5000)
        return
      }
      const { activeFolderName, activeAccountIds } = get()
      if (activeFolderName) {
        await window.glassmail.syncFolder(
          activeFolderName,
          activeAccountIds.length > 0 ? activeAccountIds : undefined
        )
      }
      await get().refreshAll()
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : 'Sync failed', undefined, 5000)
    } finally {
      set({ isSyncing: false })
    }
  },

  saveSettings: async (s) => {
    const res = await window.glassmail.saveSettings(s)
    // Not saved (for example, a confirmation dialog was declined): keep what is stored
    if (!res || res.ok === false) return false
    configureRegion(s)
    document.documentElement.setAttribute('data-theme', s.theme)
    document.documentElement.setAttribute('data-ui-theme', s.uiTheme || 'everybox')
    set({ settings: s })
    return true
  },

  checkForUpdates: async (opts) => {
    if (get().checkingForUpdates) return get().updateStatus
    set({ checkingForUpdates: true })
    try {
      const channel = opts?.channel ?? get().settings?.updateChannel ?? 'stable'
      const status = await window.glassmail.checkForUpdates({
        channel,
        force: opts?.force ?? true
      })
      set({
        updateStatus: status,
        appVersion: status.currentVersion || get().appVersion
      })
      if (!opts?.silent) {
        if (status.error) {
          get().showToast(status.error, undefined, 4000)
        } else if (status.updateAvailable) {
          const msg =
            status.channel === 'main' && status.restartRequired
              ? 'Update available: newer code is already in your checkout. Restart to apply.'
              : status.channel === 'main'
              ? `Update available: ${status.commitsBehind} commit${status.commitsBehind === 1 ? '' : 's'} behind main`
              : `Update available: ${status.targetVersion || `v${status.latestVersion}`}`
          get().showToast(msg, undefined, 4500)
        } else {
          get().showToast(`${status.runningVersionDisplay} is up to date`, undefined, 3000)
        }
      }
      return status
    } catch {
      if (!opts?.silent) {
        get().showToast('Could not check for updates', undefined, 4000)
      }
      return null
    } finally {
      set({ checkingForUpdates: false })
    }
  },

  setUpdateStatus: (status) =>
    set((state) => ({
      updateStatus: status,
      appVersion: status?.currentVersion || state.appVersion
    })),

  setUpdateProgress: (progress) =>
    set((state) => ({
      updateProgress: progress,
      applyingUpdate:
        progress && ['checking', 'downloading', 'pulling', 'building', 'restarting'].includes(progress.stage)
          ? true
          : progress === null || progress.stage === 'idle' || progress.stage === 'error'
            ? false
            : state.applyingUpdate
    })),

  openUpdateDialog: () => set({ updateDialogOpen: true }),

  closeUpdateDialog: () => set({ updateDialogOpen: false }),

  applyUpdate: async (opts) => {
    if (get().applyingUpdate) return null
    const channel = opts?.channel ?? get().updateStatus?.channel ?? get().settings?.updateChannel ?? 'stable'
    set({
      applyingUpdate: true,
      updateProgress: {
        stage: 'checking',
        channel,
        message: channel === 'main' ? 'Refreshing origin/main…' : 'Checking latest Stable release…',
        timestamp: Date.now()
      }
    })
    try {
      const result = await window.glassmail.applyUpdate({ channel })
      if (!result.ok) {
        set({
          applyingUpdate: false,
          updateProgress: {
            stage: 'error',
            channel,
            message: result.error || 'Update failed.',
            error: result.error || 'Update failed.',
            timestamp: Date.now()
          }
        })
        return result
      }
      if (!result.relaunching) {
        set({
          applyingUpdate: false,
          updateProgress: null,
          updateDialogOpen: false
        })
        if (result.openedUrl) {
          get().showToast('Opened GitHub Release in your browser', undefined, 3500)
        }
      }
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not apply update.'
      set({
        applyingUpdate: false,
        updateProgress: {
          stage: 'error',
          channel,
          message: msg,
          error: msg,
          timestamp: Date.now()
        }
      })
      return null
    }
  }
}))
