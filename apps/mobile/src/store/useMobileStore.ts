import { PermissionsAndroid } from 'react-native'
import { create } from 'zustand'
import {
  connectionFailureMessage,
  cleanDateFormat,
  cleanFirstDay,
  firstDayForLocale,
  resolveFirstDay,
  spamNotice,
  type AccountIconId,
  type AccountRowStyle,
  type DateFormatSetting,
  type FirstDaySetting,
  type InboxCategory,
  type SenderRule,
  type ThemeId
} from '@everybox/shared'
import {
  DEMO_ACCOUNTS,
  DEMO_CALENDAR_EVENTS,
  DEMO_FOLDERS,
  DEMO_THREADS,
  type MobileCalendarItem,
  type MobileFolder,
  type MobileFolderRole,
  type MobileFolderView,
  type MobileImplicitEvent,
  type MobileInvite,
  type MobileThreadItem
} from '../data/demoData'
import { inviteWindow, type InviteResponse } from '../data/calendarLogic'
import type { OutgoingAttachment, SourceDraftRef } from '../data/composeLogic'
import { recipientsIn, sendFailureReason } from '../data/composeLogic'
import { offerCompose } from '../data/composeHandoff'
import { discardPickedFiles, sweepPickedFiles } from '../data/attachmentFiles'
import {
  accountHasCustomFolders,
  destinationLabel,
  folderLeafName,
  isGmailAccount,
  type MoveDestination,
  type OpenFolderRef
} from '../data/folderLogic'
import {
  configureBackgroundSync,
  deleteSecret,
  ensureNotificationChannels,
  getSecret,
  getSystemFirstDayOfWeek,
  mailCheckFinished,
  setInstantNotifications,
  setSecret,
  testImapConnection
} from '../../modules/everybox-mail-native/src'
import { decideThreadSenders, undoDecision } from '../sync/senderRules'
import {
  DEFAULT_GOOGLE_ANDROID_CLIENT_ID,
  forgetOAuthAccount,
  saveOAuthTokens,
  signInWithGooglePkce,
  signInWithMicrosoftPkce,
  type StoredOAuthTokens
} from '../sync/oauthClients'
import {
  getDateFormatContext,
  cancelQueuedMove,
  cancelQueuedMutation,
  deleteAccountById,
  deleteCalendarEventById,
  getMessageRemoteRef,
  loadThreadMessages,
  updateMessageInvite,
  updateThreadImplicitEvent,
  deleteCalendarFeedById,
  deleteDraft,
  deleteThreadsLocally,
  enqueueSendEmail,
  enqueueThreadMove,
  enqueueThreadMutation,
  getKvSetting,
  listAccounts,
  listCalendarFeeds,
  listDrafts,
  listDraftSends,
  listFailedSends,
  listQueuedFileUris,
  releaseQueuedMoves,
  removeFailedSend,
  retryFailedSend,
  listFolders,
  loadCalendarEventsForUi,
  loadFolderCounts,
  loadSavedPreferences,
  loadThreadsForUi,
  loadUnreadCountsByAccount,
  openMobileDb,
  reconcileFolderThreads,
  renameFolderLocally,
  replaceFoldersForAccount,
  saveDraft,
  savePreference,
  setAccountEnabled,
  setKvSetting,
  updateAccountAppearance as dbUpdateAccountAppearance,
  upsertAccount,
  upsertCalendarFeed,
  setDesktopProvider,
  type StoredAccount,
  type StoredCalendarFeed,
  type StoredDraft,
  type FailedSend,
  type ThreadFolderSnapshot
} from '../db/mobileDatabase'
import {
  createRemoteOrLocalEvent,
  deleteRemoteOrLocalEvent,
  isPublicHttpsUrl,
  syncAllCalendars,
  updateRemoteOrLocalEvent,
  type CalendarEventEdit,
  type MobileCalendarSyncError
} from '../sync/calendarSync'
import {
  companionSecretKey,
  createCompanionEventFromImplicit,
  createCompanionFolder,
  fetchCompanionInviteConflicts,
  forwardCompanionInvite,
  proposeCompanionInviteTime,
  removeCompanionCancelledInvite,
  respondCompanionInvite,
  type CompanionInviteConflict,
  type CompanionInviteRef,
  deleteCompanionFolder,
  listCompanionFolders,
  moveCompanionThreads,
  planCompanionAccounts,
  renameCompanionFolder,
  saveCompanionToken,
  type CompanionCredentials,
  type CompanionDesktopAccount
} from '../sync/companionClient'
import {
  DEFAULT_AI_CONFIG,
  type MobileAiConfig
} from '../ai/mobileAi'
import {
  checkMail,
  flushAccountQueue,
  forgetCompanionSyncToken,
  secretKeyForAccount,
  subscribeSyncProgress,
  syncAllAccounts,
  syncFolderContents,
  syncSingleAccount
} from '../sync/syncCoordinator'

export interface UndoToastState {
  id: number
  message: string
  durationMs: number
  onUndo?: () => void
}

/** How to sign in to an IMAP account. */
export interface ImapSignIn {
  username?: string
  password: string
  imapHost: string
  imapPort: number
  imapSecure: boolean
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
}

export interface ConnectImapInput extends ImapSignIn {
  name: string
  email: string
  color: string
  icon: AccountIconId
}

export interface ConnectOAuthInput {
  provider: 'gmail' | 'microsoft'
  clientId: string
  name?: string
  color: string
  icon: AccountIconId
}

export type BulkThreadAction =
  | 'archive'
  | 'unarchive'
  | 'trash'
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'

export interface SendReplyOptions {
  inReplyTo?: string
  references?: string
  gmailThreadId?: string
  cc?: string | string[]
  bcc?: string | string[]
  sendAfter?: number
  draftId?: string
}

export interface SendComposedEmailInput {
  accountId: string
  to: string
  subject: string
  body: string
  scheduledLabel?: string
  inReplyTo?: string
  references?: string
  gmailThreadId?: string
  cc?: string | string[]
  bcc?: string | string[]
  sendAfter?: number
  draftId?: string
  /** Files picked in the composer; removed from the device once the message has gone */
  attachments?: OutgoingAttachment[]
  /** Synced server draft being sent (removed from Drafts after send; optionally preserves HTML/attachments) */
  sourceDraft?: SourceDraftRef
  /** Tentative scheduling hold batches created while drafting this email */
  schedulingHoldBatchIds?: string[]
}

function parseRecipientList(input?: string | string[]): string[] | undefined {
  if (!input) return undefined
  const parsed = recipientsIn([input].flat().join(' '))
  return parsed.length > 0 ? parsed : undefined
}

const EMPTY_FOLDER_COUNTS: Record<MobileFolderView, number> = {
  inbox: 0,
  starred: 0,
  sent: 0,
  drafts: 0,
  archive: 0,
  trash: 0,
  junk: 0,
  all: 0
}

function computeDemoUnreadCounts(threads: MobileThreadItem[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const t of threads) {
    if (t.folderRole === 'inbox' && !t.isRead) {
      counts[t.accountId] = (counts[t.accountId] ?? 0) + 1
    }
  }
  return counts
}

function computeDemoFolderCounts(
  threads: MobileThreadItem[],
  drafts: StoredDraft[],
  focusAccountId: string | 'all'
): Record<MobileFolderView, number> {
  const counts: Record<MobileFolderView, number> = { ...EMPTY_FOLDER_COUNTS }
  for (const t of threads) {
    if (focusAccountId !== 'all' && t.accountId !== focusAccountId) continue
    if (t.folderRole !== 'custom') counts[t.folderRole] += 1
    if (t.folderRole !== 'trash' && t.folderRole !== 'junk') {
      counts.all += 1
      if (t.isStarred) counts.starred += 1
    }
  }
  for (const d of drafts) {
    if (focusAccountId !== 'all' && d.accountId !== focusAccountId) continue
    counts.drafts += 1
  }
  return counts
}

interface MobileAppState {
  initialized: boolean
  isDemoMode: boolean
  themeId: ThemeId
  rowStyle: AccountRowStyle
  /** Tablet thread list width the person dragged the divider to; null means the layout's default */
  listPaneWidth: number | null
  backgroundSyncEnabled: boolean
  instantNotificationsEnabled: boolean
  smartIntentBarEnabled: boolean
  firstDayOfWeek: FirstDaySetting
  /** 'us' keeps AM/PM labels on the calendar's hours and in time pickers */
  hourLabels: DateFormatSetting
  aiConfig: MobileAiConfig
  activeFolder: MobileFolderView
  /** The custom folder being viewed; `activeFolder` is the built-in view shown when this is null */
  openFolder: OpenFolderRef | null
  /** Folders of every account that lists them, for the folder pane and the Move-to-Folder picker */
  folders: MobileFolder[]
  isFolderLoading: boolean
  focusAccountId: string | 'all'
  category: InboxCategory
  unreadOnly: boolean
  unreadCountsByAccount: Record<string, number>
  folderCounts: Record<MobileFolderView, number>
  selectedThreadIds: string[]
  drafts: StoredDraft[]
  /** A conversation opened although it is too old for the lists; kept in `threads` until another one is */
  openedThreadId: string | null
  /** Messages this device gave up sending, waiting for the person to decide */
  failedSends: FailedSend[]
  /** Saved drafts on their way out, by message id; `waiting` while the send can still be undone */
  draftSends: Record<string, 'waiting' | 'sending' | 'scheduled'>
  accounts: StoredAccount[]
  threads: MobileThreadItem[]
  calendarEvents: MobileCalendarItem[]
  calendarFeeds: StoredCalendarFeed[]
  calendarSyncErrors: MobileCalendarSyncError[]
  isSyncing: boolean
  isCalendarSyncing: boolean
  toast: UndoToastState | null

  initApp: () => Promise<void>
  reloadFromDb: () => void
  reloadThreadsFromDb: () => void
  enterDemoMode: () => void
  exitDemoMode: () => void
  setThemeId: (id: ThemeId) => void
  setRowStyle: (style: AccountRowStyle) => void
  /** Saves the tablet thread list width (call when a drag ends); null goes back to the default */
  setListPaneWidth: (width: number | null) => void
  setBackgroundSyncEnabled: (enabled: boolean) => void
  setInstantNotificationsEnabled: (enabled: boolean) => void
  setSmartIntentBarEnabled: (enabled: boolean) => void
  setFirstDayOfWeek: (day: FirstDaySetting) => void
  setHourLabels: (format: DateFormatSetting) => void
  setAiConfig: (patch: Partial<MobileAiConfig>) => void
  setActiveFolder: (folder: MobileFolderView) => void
  openCustomFolder: (folder: MobileFolder) => void
  refreshOpenFolder: () => Promise<void>
  createFolder: (accountId: string, name: string, parent?: MobileFolder | null) => Promise<boolean>
  renameFolder: (folder: MobileFolder, newName: string) => Promise<boolean>
  deleteFolder: (folder: MobileFolder) => Promise<boolean>
  moveThreadsToFolder: (threadIds: string[], destination: MoveDestination) => void
  /** Files mail in Junk, or back in the Inbox, and does the same with the sender's later mail */
  markSpam: (threadIds: string[], spam: boolean) => void
  setFocusAccount: (id: string | 'all') => void
  selectFocusAccount: (id: string | 'all') => void
  setCategory: (category: InboxCategory) => void
  setUnreadOnly: (unreadOnly: boolean) => void
  toggleThreadSelection: (threadId: string) => void
  clearSelection: () => void
  selectAllThreads: (ids: string[]) => void
  connectImapAccount: (input: ConnectImapInput) => Promise<void>
  connectOAuthAccount: (input: ConnectOAuthInput) => Promise<void>
  /** Checks and saves new sign-in details of a connected IMAP account; an empty password keeps the saved one */
  updateImapAccount: (accountId: string, input: ImapSignIn) => Promise<void>
  /** Signs in again to a connected Google or Microsoft account, keeping its mail */
  reconnectOAuthAccount: (accountId: string) => Promise<void>
  connectCompanionAccounts: (input: {
    baseUrl: string
    credentials: CompanionCredentials
    accounts: CompanionDesktopAccount[]
  }) => Promise<void>
  updateAccountAppearance: (
    accountId: string,
    patch: { name?: string; color?: string; icon?: AccountIconId }
  ) => void
  toggleAccountEnabled: (accountId: string, enabled: boolean) => void
  removeAccount: (accountId: string) => Promise<void>
  createCalendarEvent: (opts: {
    accountId?: string
    title: string
    startAt: number
    endAt: number
    allDay: boolean
    location?: string
    description?: string
    recurrence?: string
  }) => Promise<boolean>
  createCalendarEventBatch: (
    items: Array<{
      accountId?: string
      title: string
      startAt: number
      endAt: number
      allDay: boolean
      location?: string
      description?: string
      showAs?: 'tentative' | 'busy'
    }>
  ) => Promise<{ created: Array<{ eventId: string; startAt: number; endAt: number }>; failed: number }>
  deleteCalendarEvent: (
    eventId: string,
    opts?: { allowSeriesDelete?: boolean }
  ) => Promise<'deleted' | 'series_confirm_required' | 'failed'>
  deleteCalendarEventSilent: (eventId: string) => Promise<boolean>
  /** Saves an edit to an event; false (with a message shown) when it could not be saved. */
  updateCalendarEvent: (eventId: string, edit: CalendarEventEdit) => Promise<boolean>
  updateCalendarEventSilent: (eventId: string, edit: CalendarEventEdit) => Promise<{ ok: boolean; error?: string }>
  /** Counts changes to invites and found meetings, so an open conversation re-reads them. */
  inviteRevision: number
  respondToInvite: (threadId: string, messageId: string, response: InviteResponse) => Promise<InviteActionResult>
  removeCancelledInvite: (threadId: string, messageId: string) => Promise<InviteActionResult>
  proposeInviteNewTime: (
    threadId: string,
    messageId: string,
    proposal: { startAt: number; endAt: number; comment?: string }
  ) => Promise<InviteActionResult>
  forwardInvite: (
    threadId: string,
    messageId: string,
    payload: { to: string[]; note?: string }
  ) => Promise<InviteActionResult>
  /** The desktop's clash check across every shared account; null when it cannot be asked. */
  loadInviteConflicts: (threadId: string, messageId: string) => Promise<CompanionInviteConflict[] | null>
  /** Adds the meeting found in a conversation's text to the calendar. */
  addImplicitEvent: (threadId: string) => Promise<InviteActionResult>
  addIcsFeed: (name: string, url: string, color?: string) => Promise<void>
  removeIcsFeed: (feedId: string) => void
  dismissCalendarSyncErrors: () => void
  /** Loads a conversation the lists left out, such as an old search result, so it can be read and acted on */
  openStoredThread: (threadId: string) => void
  markThreadRead: (threadId: string, isRead: boolean) => void
  toggleStarThread: (threadId: string) => void
  archiveThread: (threadId: string) => void
  unarchiveThread: (threadId: string) => void
  trashThread: (threadId: string) => void
  deleteThreadPermanently: (threadId: string) => void
  bulkThreadAction: (threadIds: string[], action: BulkThreadAction) => void
  saveLocalDraft: (draft: Omit<StoredDraft, 'updatedAt'>) => void
  deleteLocalDraft: (draftId: string, opts?: { preserveSchedulingHolds?: boolean }) => void
  sendReplyWithUndo: (
    threadId: string,
    /** Whose message is answered, chosen when the reply was begun */
    recipients: Array<{ name: string; email: string }>,
    body: string,
    opts?: SendReplyOptions
  ) => void
  sendComposedEmailWithUndo: (opts: SendComposedEmailInput) => void
  /** Stops a saved draft that is `waiting` and keeps it in Drafts */
  undoDraftSend: (messageId: string) => void
  retryFailedSend: (id: string) => void
  /** Turns a failed message back into a draft and returns the composer's route params; null when it is gone */
  editFailedSend: (id: string) => Record<string, string> | null
  deleteFailedSend: (id: string) => void
  showToast: (message: string, onUndo?: () => void, durationMs?: number) => void
  dismissToast: () => void
  triggerUndo: () => void
  triggerSync: () => Promise<void>
  triggerCalendarSync: () => Promise<void>
}

let toastSeq = 1
let toastTimeout: ReturnType<typeof setTimeout> | null = null
/** Takes back the send of a saved draft, by message id, for as long as it can be undone. */
const draftSendUndos = new Map<string, () => void>()
const pendingFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
const pendingFlushFns = new Map<string, () => void>()
let activeUndoFlushKey: string | null = null
let lastWorkManagerSig: string | null = null
let lastCalendarSyncAt = 0
let calendarSyncInFlight: Promise<void> | null = null
const CALENDAR_SYNC_COOLDOWN_MS = 5 * 60_000
const UNDO_TRIAGE_MS = 3500
// Longer: it says who is blocked, which takes reading
const UNDO_SPAM_MS = 6000

function scheduleBackgroundFlush(key: string, delayMs: number, fn: () => void): void {
  const existing = pendingFlushTimers.get(key)
  if (existing) clearTimeout(existing)
  pendingFlushFns.set(key, fn)
  const timer = setTimeout(() => {
    pendingFlushTimers.delete(key)
    pendingFlushFns.delete(key)
    if (activeUndoFlushKey === key) activeUndoFlushKey = null
    fn()
  }, delayMs)
  pendingFlushTimers.set(key, timer)
}

function flushScheduledNow(key: string): void {
  const timer = pendingFlushTimers.get(key)
  const fn = pendingFlushFns.get(key)
  if (timer) clearTimeout(timer)
  pendingFlushTimers.delete(key)
  pendingFlushFns.delete(key)
  if (activeUndoFlushKey === key) activeUndoFlushKey = null
  if (fn) fn()
}

function flushSupersededUndo(): void {
  if (activeUndoFlushKey) {
    flushScheduledNow(activeUndoFlushKey)
  }
}

function cancelBackgroundFlush(key: string): void {
  const existing = pendingFlushTimers.get(key)
  if (existing) {
    clearTimeout(existing)
    pendingFlushTimers.delete(key)
  }
  pendingFlushFns.delete(key)
  if (activeUndoFlushKey === key) activeUndoFlushKey = null
}

function syncWorkManagerSchedule(enabled: boolean, accounts: StoredAccount[]): void {
  const imapPayload = accounts
    .filter((a) => a.isEnabled && a.provider === 'imap' && a.imapHost)
    .map((a) => ({
      id: a.id,
      name: a.name,
      email: a.email,
      username: a.username || a.email,
      imapHost: a.imapHost,
      imapPort: a.imapPort || 993,
      imapSecure: a.imapSecure !== false,
      smtpHost: a.smtpHost || a.imapHost,
      smtpPort: a.smtpPort || 465,
      smtpSecure: a.smtpSecure !== false
    }))
  // The schedule covers every account type; the IMAP list is what the native Inbox watcher connects to
  const checking = enabled && accounts.some((a) => a.isEnabled)
  const payloadJson = JSON.stringify(imapPayload)
  const sig = `${checking ? 1 : 0}|${payloadJson}`
  if (sig === lastWorkManagerSig) return
  lastWorkManagerSig = sig
  void configureBackgroundSync(checking, 15, payloadJson)
  // Asked once per run, the first time there is an account to notify about (so also right after the first
  // account is connected)
  if (checking && !askedToShowNotifications) {
    askedToShowNotifications = true
    askToShowNotifications()
  }
}

let askedToShowNotifications = false

// Android 13 and later show nothing until the person allows notifications; the system asks at most twice
function askToShowNotifications(): void {
  void PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => {})
}

/**
 * The mail check with no toast, run by the open-app timer, a server announcement and the background
 * schedule (the "EveryBoxMailCheck" task in index.js). The screen is refreshed only when mail changed.
 */
export interface InviteActionResult {
  ok: boolean
  error?: string
}

/** Names an invite on the paired desktop; null when its account is not synced through one. */
function companionInviteRef(threadId: string, messageId: string): CompanionInviteRef | null {
  const thread = useMobileStore.getState().threads.find((t) => t.id === threadId)
  const account = thread ? listAccounts().find((a) => a.id === thread.accountId) : undefined
  if (!account || account.provider !== 'companion') return null
  const ref = getMessageRemoteRef(messageId)
  const prefix = `${account.id}|`
  if (!ref || !ref.remoteId || !messageId.startsWith(prefix)) return null
  return { account, desktopThreadId: ref.remoteId, desktopMessageId: messageId.slice(prefix.length) }
}

const NEEDS_DESKTOP = 'Meeting invites can be answered for accounts synced through EveryBox Desktop.'

/** Applies a change to one message's invite: in memory for the demo, in the database otherwise. */
function patchInvite(threadId: string, messageId: string, change: (invite: MobileInvite) => MobileInvite): void {
  const state = useMobileStore.getState()
  if (state.isDemoMode) {
    useMobileStore.setState({
      threads: state.threads.map((t) =>
        t.id === threadId
          ? { ...t, messages: t.messages.map((m) => (m.id === messageId && m.invite ? { ...m, invite: change(m.invite) } : m)) }
          : t
      ),
      inviteRevision: state.inviteRevision + 1
    })
    return
  }
  const invite = loadThreadMessages(threadId).find((m) => m.id === messageId)?.invite
  if (invite) updateMessageInvite(messageId, change(invite))
  useMobileStore.setState({ inviteRevision: state.inviteRevision + 1 })
}

function patchImplicitEvent(threadId: string, event: MobileImplicitEvent): void {
  const state = useMobileStore.getState()
  if (!state.isDemoMode) updateThreadImplicitEvent(threadId, event)
  useMobileStore.setState({
    threads: state.threads.map((t) => (t.id === threadId ? { ...t, implicitEvent: event } : t)),
    inviteRevision: state.inviteRevision + 1
  })
}

function findInvite(threadId: string, messageId: string): MobileInvite | undefined {
  const state = useMobileStore.getState()
  const messages = state.isDemoMode
    ? state.threads.find((t) => t.id === threadId)?.messages ?? []
    : loadThreadMessages(threadId)
  return messages.find((m) => m.id === messageId)?.invite
}

function demoCalendarItem(
  thread: MobileThreadItem,
  id: string,
  fields: { title: string; startAt: number; endAt: number; allDay: boolean; location?: string; meetingUrl?: string }
): MobileCalendarItem {
  const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const mins = Math.round((fields.endAt - fields.startAt) / 60_000)
  return {
    id,
    accountId: thread.accountId,
    accountColor: thread.accountColor,
    accountIcon: thread.accountIcon,
    accountEmail: thread.accountEmail,
    calendarId: 'demo',
    calendarName: thread.accountName,
    remoteId: id,
    title: fields.title,
    description: '',
    location: fields.location || '',
    meetingUrl: fields.meetingUrl,
    startAt: fields.startAt,
    endAt: fields.endAt,
    allDay: fields.allDay,
    attendees: [],
    status: 'confirmed',
    source: 'local',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: '',
    startLabel: fields.allDay ? 'All day' : time(fields.startAt),
    endLabel: fields.allDay ? '' : time(fields.endAt),
    durationLabel: fields.allDay ? 'All day' : mins < 60 ? `${mins} min` : mins % 60 === 0 ? `${mins / 60}h` : `${Math.floor(mins / 60)}h ${mins % 60}m`
  }
}

function refuseConnected(email: string): void {
  const existing = listAccounts().find((a) => a.email.toLowerCase() === email)
  if (existing) throw new Error(`${email} is already connected, as "${existing.name}". You can change its sign-in in Settings.`)
}

const signInWith = (provider: 'gmail' | 'microsoft', clientId: string): Promise<StoredOAuthTokens> =>
  provider === 'gmail' ? signInWithGooglePkce(clientId) : signInWithMicrosoftPkce(clientId)

const signedInAgain = (account: StoredAccount, clientId: string): StoredAccount => ({
  ...account,
  isEnabled: true,
  oauthClientId: clientId.trim(),
  syncStatus: 'syncing',
  lastError: undefined,
  syncError: undefined
})

/** Tries both mail servers and returns what an account stores about them; throws in plain words when one refuses. */
async function checkImapSignIn(email: string, input: ImapSignIn) {
  const servers = {
    username: (input.username || email).trim(),
    imapHost: input.imapHost.trim(),
    imapPort: input.imapPort,
    imapSecure: input.imapSecure,
    smtpHost: input.smtpHost.trim(),
    smtpPort: input.smtpPort,
    smtpSecure: input.smtpSecure
  }
  const tested = await testImapConnection({ email, password: input.password, ...servers }).catch((err) => {
    // The mail engine names its own time limit in every failure to connect
    const raw = errorText(err).replace(/timeout -?\d+;?/, '')
    const sending = servers.smtpHost !== servers.imapHost && raw.includes(servers.smtpHost)
    throw new Error(connectionFailureMessage(raw, servers.imapHost, sending ? servers.smtpHost : servers.imapHost))
  })
  return { ...servers, specialFoldersJson: JSON.stringify(tested.specialFolders || { inbox: 'INBOX' }) }
}

/** What the queue on this device says about messages that did not go out yet, and the drafts waiting to be undone. */
function outbox(): Pick<MobileAppState, 'failedSends' | 'draftSends'> {
  const waiting = Object.entries(useMobileStore.getState().draftSends).filter(([, state]) => state === 'waiting')
  return { failedSends: listFailedSends(), draftSends: { ...listDraftSends(), ...Object.fromEntries(waiting) } }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export async function checkMailQuietly(opts: {
  accountId?: string
  polledOnly?: boolean
  forceFull?: boolean
  companionOnly?: boolean
  /** Set when the native side started the check and waits to hear that it is over */
  checkId?: number
}): Promise<void> {
  try {
    const synced = await checkMail(opts)
    const state = useMobileStore.getState()
    if (synced > 0 && state.initialized && !state.isDemoMode) {
      state.reloadThreadsFromDb()
    }
    // A message given up during this check changes nothing that is counted above
    if (state.initialized && !state.isDemoMode) useMobileStore.setState({ ...outbox() })
  } finally {
    if (opts.checkId) mailCheckFinished(opts.checkId)
  }
}

/**
 * Syncs direct mobile calendars (Google, Microsoft, ICS) with cooldown and in-flight deduplication,
 * and always refreshes calendarEvents from SQLite afterward so deletions/prunes reach the UI.
 */
export function syncCalendarsQuietly(opts?: {
  force?: boolean
  showErrorToast?: () => boolean
}): Promise<void> {
  const state = useMobileStore.getState()
  if (!state.initialized || state.isDemoMode) return Promise.resolve()
  if (calendarSyncInFlight) return calendarSyncInFlight
  const now = Date.now()
  if (
    !opts?.force &&
    now - lastCalendarSyncAt < CALENDAR_SYNC_COOLDOWN_MS &&
    state.calendarSyncErrors.length === 0
  ) {
    return Promise.resolve()
  }
  const run = syncAllCalendars()
    .then((res) => {
      lastCalendarSyncAt = Date.now()
      const current = useMobileStore.getState()
      if (current.isDemoMode) {
        useMobileStore.setState({ calendarSyncErrors: res.errors })
        return
      }
      useMobileStore.setState({
        calendarSyncErrors: res.errors,
        calendarEvents: loadCalendarEventsForUi(listAccounts())
      })
      if (res.errors.length > 0 && opts?.showErrorToast?.()) {
        const first = res.errors[0]
        current.showToast(`Calendar sync issue: ${first.targetName}: ${first.error}`, undefined, 4000)
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      useMobileStore.setState({
        calendarSyncErrors: [
          { targetId: 'calendar', targetName: 'Calendar', source: 'ics', error: msg }
        ]
      })
      if (opts?.showErrorToast?.()) {
        useMobileStore.getState().showToast(`Calendar sync failed: ${msg}`, undefined, 4000)
      }
    })
    .finally(() => {
      if (calendarSyncInFlight === run) calendarSyncInFlight = null
    })
  calendarSyncInFlight = run
  return run
}

export const useMobileStore = create<MobileAppState>((set, get) => {
  const refreshCounts = (): void => {
    const state = get()
    if (state.isDemoMode) {
      set({
        unreadCountsByAccount: computeDemoUnreadCounts(state.threads),
        folderCounts: computeDemoFolderCounts(state.threads, state.drafts, state.focusAccountId)
      })
      return
    }
    try {
      set({
        unreadCountsByAccount: loadUnreadCountsByAccount(),
        folderCounts: loadFolderCounts(
          state.focusAccountId === 'all' ? null : state.focusAccountId
        )
      })
    } catch {
      // Ignore DB count refresh errors
    }
  }

  const flushQueueWithErrorToast = (accountId: string): void => {
    void flushAccountQueue(accountId)
      .then((result) => {
        // A saved draft leaves its conversation when it is sent; one that was not sent is shown again
        if (result.errors.length > 0 || Object.keys(get().draftSends).length > 0) get().reloadThreadsFromDb()
        if (result.errors.length > 0) {
          const reason = sendFailureReason(result.errors[0])
          const unsent = get().failedSends.some((f) => f.message.accountId === accountId && f.reason === reason)
          get().showToast(unsent ? `Message not sent. ${reason}` : `Action failed: ${result.errors[0]}`, undefined, 4500)
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        get().showToast(`Action failed: ${msg}`, undefined, 4500)
      })
  }

  /** Stores an account whose sign-in was just checked, and fetches its mail. */
  const connected = async (account: StoredAccount, done = 'Connected'): Promise<void> => {
    upsertAccount(account)
    get().reloadFromDb()
    set({ isSyncing: true })
    try {
      await syncSingleAccount(account)
      get().reloadFromDb()
      get().showToast(`${done} ${account.name}`, undefined, 2600)
    } finally {
      set({ isSyncing: false })
    }
  }

  return {
  initialized: false,
  isDemoMode: false,
  themeId: 'dark',
  rowStyle: 'gradient',
  listPaneWidth: null,
  backgroundSyncEnabled: true,
  instantNotificationsEnabled: false,
  smartIntentBarEnabled: true,
  firstDayOfWeek: 'system',
  hourLabels: 'system',
  aiConfig: DEFAULT_AI_CONFIG,
  activeFolder: 'inbox',
  openFolder: null,
  folders: [],
  isFolderLoading: false,
  focusAccountId: 'all',
  category: 'all',
  unreadOnly: false,
  unreadCountsByAccount: {},
  folderCounts: { ...EMPTY_FOLDER_COUNTS },
  selectedThreadIds: [],
  drafts: [],
  openedThreadId: null,
  failedSends: [],
  draftSends: {},
  accounts: [],
  threads: [],
  calendarEvents: [],
  calendarFeeds: [],
  calendarSyncErrors: [],
  isSyncing: false,
  isCalendarSyncing: false,
  toast: null,

  initApp: async () => {
    if (get().initialized) return
    void ensureNotificationChannels()
    try {
      await openMobileDb()
      const prefs = loadSavedPreferences()
      set({
        firstDayOfWeek: cleanFirstDay(getKvSetting('firstDayOfWeek')),
        hourLabels: cleanDateFormat(getKvSetting('hourLabels'))
      })
      const bgPref = getKvSetting('backgroundSyncEnabled')
      const bgEnabled = bgPref === null ? true : bgPref === '1'
      const instantEnabled = getKvSetting('instantNotificationsEnabled') === '1'
      const smartPref = getKvSetting('smartIntentBarEnabled')
      const smartEnabled = smartPref === null ? true : smartPref === '1'
      let aiConfig: MobileAiConfig = DEFAULT_AI_CONFIG
      const rawAi = getKvSetting('aiConfig')
      if (rawAi) {
        try {
          aiConfig = { ...DEFAULT_AI_CONFIG, ...(JSON.parse(rawAi) as Partial<MobileAiConfig>) }
        } catch {}
      }
      const storedAccounts = listAccounts()
      const feeds = listCalendarFeeds()
      const storedDrafts = listDrafts()
      sweepPickedFiles(listQueuedFileUris())
      if (storedAccounts.length > 0) {
        const restoredFocus: string | 'all' =
          prefs.focusAccountId && storedAccounts.some((a) => a.id === prefs.focusAccountId)
            ? prefs.focusAccountId
            : 'all'
        const storedThreads = loadThreadsForUi(storedAccounts)
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        const storedFolders = listFolders()
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(restoredFocus === 'all' ? null : restoredFocus)
        syncWorkManagerSchedule(bgEnabled, storedAccounts)
        void setInstantNotifications(instantEnabled)
        set({
          initialized: true,
          isDemoMode: false,
          themeId: prefs.themeId,
          rowStyle: prefs.rowStyle,
          listPaneWidth: prefs.listPaneWidth,
          backgroundSyncEnabled: bgEnabled,
          instantNotificationsEnabled: instantEnabled,
          smartIntentBarEnabled: smartEnabled,
          aiConfig,
          activeFolder: prefs.activeFolder,
          focusAccountId: restoredFocus,
          category: prefs.category,
          unreadOnly: prefs.unreadOnly,
          unreadCountsByAccount,
          folderCounts,
          selectedThreadIds: [],
          drafts: storedDrafts,
          ...outbox(),
          accounts: storedAccounts,
          threads: storedThreads,
          folders: storedFolders,
          calendarEvents: storedEvents,
          calendarFeeds: feeds
        })
        // Quiet initial sync so launching the app never flashes a spinner or "Synced" toast
        void checkMailQuietly({ forceFull: true })
        void syncCalendarsQuietly({ force: true })
      } else {
        set({
          initialized: true,
          isDemoMode: false,
          themeId: prefs.themeId,
          rowStyle: prefs.rowStyle,
          listPaneWidth: prefs.listPaneWidth,
          backgroundSyncEnabled: bgEnabled,
          instantNotificationsEnabled: instantEnabled,
          smartIntentBarEnabled: smartEnabled,
          aiConfig,
          activeFolder: prefs.activeFolder,
          focusAccountId: 'all',
          category: prefs.category,
          unreadOnly: prefs.unreadOnly,
          unreadCountsByAccount: {},
          folderCounts: { ...EMPTY_FOLDER_COUNTS },
          selectedThreadIds: [],
          drafts: storedDrafts,
          accounts: [],
          threads: [],
          calendarEvents: [],
          calendarFeeds: feeds
        })
      }
    } catch (err) {
      set({ initialized: true })
      get().showToast(err instanceof Error ? err.message : 'Mail storage could not be opened.', undefined, 8000)
    }
  },

  enterDemoMode: () => {
    set({
      isDemoMode: true,
      activeFolder: 'inbox',
      openFolder: null,
      folders: DEMO_FOLDERS,
      focusAccountId: 'all',
      unreadOnly: false,
      selectedThreadIds: [],
      drafts: [],
      accounts: DEMO_ACCOUNTS,
      threads: DEMO_THREADS,
      unreadCountsByAccount: computeDemoUnreadCounts(DEMO_THREADS),
      folderCounts: computeDemoFolderCounts(DEMO_THREADS, [], 'all'),
      calendarEvents: DEMO_CALENDAR_EVENTS
    })
  },

  exitDemoMode: () => {
    set({
      isDemoMode: false,
      activeFolder: 'inbox',
      openFolder: null,
      folders: [],
      focusAccountId: 'all',
      unreadOnly: false,
      selectedThreadIds: [],
      drafts: [],
      unreadCountsByAccount: {},
      folderCounts: { ...EMPTY_FOLDER_COUNTS },
      accounts: [],
      threads: [],
      calendarEvents: []
    })
  },

  reloadThreadsFromDb: () => {
    try {
      const storedAccounts = listAccounts()
      const storedDrafts = listDrafts()
      if (storedAccounts.length > 0) {
        const storedFolders = listFolders()
        // An open folder that no longer exists (deleted or renamed elsewhere) falls back to the built-in view
        const stillOpen = get().openFolder
        const openFolder =
          stillOpen && storedFolders.some((f) => f.id === stillOpen.id) ? stillOpen : null
        const storedThreads = loadThreadsForUi(storedAccounts, { openFolder, alsoId: get().openedThreadId })
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        const currentFocus = get().focusAccountId
        const nextFocus =
          currentFocus === 'all' || storedAccounts.some((a) => a.id === currentFocus)
            ? currentFocus
            : 'all'
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(nextFocus === 'all' ? null : nextFocus)
        set({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          folders: storedFolders,
          openFolder,
          calendarEvents: storedEvents,
          unreadCountsByAccount,
          folderCounts,
          drafts: storedDrafts,
          ...outbox(),
          focusAccountId: nextFocus
        })
      }
    } catch {
      // Ignore DB reload errors
    }
  },

  reloadFromDb: () => {
    try {
      const storedAccounts = listAccounts()
      const feeds = listCalendarFeeds()
      const storedDrafts = listDrafts()
      if (storedAccounts.length > 0) {
        const storedFolders = listFolders()
        // An open folder that no longer exists (deleted or renamed elsewhere) falls back to the built-in view
        const stillOpen = get().openFolder
        const openFolder =
          stillOpen && storedFolders.some((f) => f.id === stillOpen.id) ? stillOpen : null
        const storedThreads = loadThreadsForUi(storedAccounts, { openFolder, alsoId: get().openedThreadId })
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        const currentFocus = get().focusAccountId
        const nextFocus =
          currentFocus === 'all' || storedAccounts.some((a) => a.id === currentFocus)
            ? currentFocus
            : 'all'
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(nextFocus === 'all' ? null : nextFocus)
        syncWorkManagerSchedule(get().backgroundSyncEnabled, storedAccounts)
        set({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          folders: storedFolders,
          openFolder,
          unreadCountsByAccount,
          folderCounts,
          drafts: storedDrafts,
          calendarEvents: storedEvents,
          calendarFeeds: feeds,
          focusAccountId: nextFocus
        })
      } else {
        syncWorkManagerSchedule(false, [])
        set({
          isDemoMode: false,
          focusAccountId: 'all',
          selectedThreadIds: [],
          unreadCountsByAccount: {},
          folderCounts: { ...EMPTY_FOLDER_COUNTS },
          drafts: storedDrafts,
          accounts: [],
          threads: [],
          folders: [],
          openFolder: null,
          calendarEvents: [],
          calendarFeeds: feeds
        })
      }
    } catch {
      // Ignore DB reload errors
    }
  },

  setAiConfig: (patch) => {
    const next = { ...get().aiConfig, ...patch }
    set({ aiConfig: next })
    try {
      setKvSetting('aiConfig', JSON.stringify(next))
    } catch {
      // Ignore persistence error
    }
  },

  setThemeId: (themeId) => {
    set({ themeId })
    try {
      setKvSetting('themeId', themeId)
    } catch {
      // Ignore persistence error
    }
  },

  setRowStyle: (rowStyle) => {
    set({ rowStyle })
    try {
      setKvSetting('rowStyle', rowStyle)
    } catch {
      // Ignore persistence error
    }
  },

  setListPaneWidth: (width) => {
    const next = width === null ? null : Math.round(width)
    if (get().listPaneWidth === next) return
    set({ listPaneWidth: next })
    try {
      savePreference('listPaneWidth', next === null ? null : String(next))
    } catch {
      // Ignore persistence error
    }
  },

  setBackgroundSyncEnabled: (enabled) => {
    set({ backgroundSyncEnabled: enabled })
    if (enabled) askToShowNotifications()
    try {
      setKvSetting('backgroundSyncEnabled', enabled ? '1' : '0')
      const storedAccounts = listAccounts()
      syncWorkManagerSchedule(enabled, storedAccounts)
    } catch {
      // Ignore persistence error
    }
  },

  setInstantNotificationsEnabled: (enabled) => {
    set({ instantNotificationsEnabled: enabled })
    if (enabled) askToShowNotifications()
    setKvSetting('instantNotificationsEnabled', enabled ? '1' : '0')
    void setInstantNotifications(enabled)
  },

  setSmartIntentBarEnabled: (enabled) => {
    set({ smartIntentBarEnabled: enabled })
    try {
      setKvSetting('smartIntentBarEnabled', enabled ? '1' : '0')
    } catch {
      // Ignore persistence error
    }
  },

  setFirstDayOfWeek: (firstDayOfWeek) => {
    set({ firstDayOfWeek })
    try {
      setKvSetting('firstDayOfWeek', firstDayOfWeek)
    } catch {
      // Ignore persistence error
    }
  },

  setHourLabels: (hourLabels) => {
    set({ hourLabels })
    try {
      setKvSetting('hourLabels', hourLabels)
    } catch {
      // Ignore persistence error
    }
  },

  createCalendarEvent: async (opts) => {
    if (get().isDemoMode) {
      // The sample inbox has no stored accounts or calendars; the event lives in memory like the rest of it
      const owner = get().threads.find((t) => t.accountId === opts.accountId) ?? get().threads[0] ?? DEMO_THREADS[0]
      const id = `demo-event-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      set((state) => ({
        calendarEvents: [
          ...state.calendarEvents,
          demoCalendarItem(owner, id, {
            title: opts.title,
            startAt: opts.startAt,
            endAt: opts.endAt,
            allDay: Boolean(opts.allDay),
            location: opts.location
          })
        ]
      }))
      get().showToast(`Added "${opts.title}"`, undefined, 2200)
      return true
    }
    const storedAccounts = listAccounts()
    const targetAcc = opts.accountId
      ? storedAccounts.find((a) => a.id === opts.accountId)
      : storedAccounts[0]
    try {
      const stored = await createRemoteOrLocalEvent({
        account: targetAcc,
        title: opts.title,
        startAt: opts.startAt,
        endAt: opts.endAt,
        allDay: opts.allDay,
        location: opts.location,
        description: opts.description,
        recurrence: opts.recurrence
      })
      if (stored) get().reloadFromDb()
      else void get().triggerCalendarSync()
      get().showToast(`Added "${opts.title}"`, undefined, 2200)
      return true
    } catch (err) {
      get().showToast(`The event was not saved. ${errorText(err)}`, undefined, 5000)
      return false
    }
  },

  createCalendarEventBatch: async (items) => {
    const created: Array<{ eventId: string; startAt: number; endAt: number }> = []
    let failed = 0
    if (items.length === 0) return { created, failed }
    if (get().isDemoMode) {
      const added: MobileCalendarItem[] = []
      for (const opts of items) {
        const owner =
          get().threads.find((t) => t.accountId === opts.accountId) ?? get().threads[0] ?? DEMO_THREADS[0]
        const id = `demo-event-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        added.push({
          ...demoCalendarItem(owner, id, {
            title: opts.title,
            startAt: opts.startAt,
            endAt: opts.endAt,
            allDay: Boolean(opts.allDay),
            location: opts.location
          }),
          ...(opts.showAs === 'tentative' ? { status: 'tentative' as const } : {})
        })
        created.push({ eventId: id, startAt: opts.startAt, endAt: opts.endAt })
      }
      set((state) => ({ calendarEvents: [...state.calendarEvents, ...added] }))
      return { created, failed }
    }
    const storedAccounts = listAccounts()
    let needsSync = false
    for (const opts of items) {
      const targetAcc = opts.accountId
        ? storedAccounts.find((a) => a.id === opts.accountId)
        : storedAccounts[0]
      try {
        const stored = await createRemoteOrLocalEvent({
          account: targetAcc,
          title: opts.title,
          startAt: opts.startAt,
          endAt: opts.endAt,
          allDay: opts.allDay,
          location: opts.location,
          description: opts.description,
          showAs: opts.showAs
        })
        if (stored) {
          created.push({ eventId: stored.id, startAt: opts.startAt, endAt: opts.endAt })
        } else {
          needsSync = true
          failed += 1
        }
      } catch {
        failed += 1
      }
    }
    if (created.length > 0) get().reloadFromDb()
    else if (needsSync) void get().triggerCalendarSync()
    return { created, failed }
  },

  deleteCalendarEventSilent: async (eventId) => {
    if (get().isDemoMode) {
      set((state) => ({
        calendarEvents: state.calendarEvents.filter((e) => e.id !== eventId)
      }))
      return true
    }
    const existing = get().calendarEvents.find((e) => e.id === eventId)
    if (!existing) {
      deleteCalendarEventById(eventId)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      return true
    }
    const storedAccounts = listAccounts()
    const account = storedAccounts.find((a) => a.id === existing.accountId)
    try {
      await deleteRemoteOrLocalEvent(account, existing)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      return true
    } catch {
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      return false
    }
  },

  updateCalendarEventSilent: async (eventId, edit) => {
    const existing = get().calendarEvents.find((e) => e.id === eventId)
    if (!existing) {
      return { ok: false, error: 'That calendar hold was already removed from your calendar.' }
    }
    if (get().isDemoMode) {
      set((state) => ({
        calendarEvents: state.calendarEvents.map((e) =>
          e.id === eventId
            ? {
                ...demoCalendarItem(
                  {
                    ...DEMO_THREADS[0],
                    accountId: e.accountId,
                    accountColor: e.accountColor,
                    accountIcon: e.accountIcon ?? 'home',
                    accountEmail: e.accountEmail,
                    accountName: e.calendarName
                  },
                  e.id,
                  { ...edit, meetingUrl: e.meetingUrl }
                ),
                calendarId: e.calendarId,
                remoteId: e.remoteId,
                description: edit.description,
                attendees:
                  edit.attendees && edit.attendees.length > 0
                    ? edit.attendees.map((email) => ({ name: email, email, status: 'needsAction' as const }))
                    : e.attendees,
                status:
                  edit.showAs === 'tentative'
                    ? 'tentative'
                    : edit.showAs === 'busy'
                      ? 'confirmed'
                      : e.status,
                source: e.source
              }
            : e
        )
      }))
      return { ok: true }
    }
    try {
      const account = listAccounts().find((a) => a.id === existing.accountId)
      await updateRemoteOrLocalEvent(account, existing, edit)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  deleteCalendarEvent: async (eventId, opts) => {
    if (get().isDemoMode) {
      set((state) => ({
        calendarEvents: state.calendarEvents.filter((e) => e.id !== eventId)
      }))
      get().showToast('Event deleted', undefined, 2000)
      return 'deleted'
    }
    const existing = get().calendarEvents.find((e) => e.id === eventId)
    if (!existing) {
      deleteCalendarEventById(eventId)
      get().reloadFromDb()
      get().showToast('Event deleted', undefined, 2000)
      return 'deleted'
    }
    const storedAccounts = listAccounts()
    const account = storedAccounts.find((a) => a.id === existing.accountId)
    set((state) => ({
      calendarEvents: state.calendarEvents.filter((e) => e.id !== eventId)
    }))
    try {
      await deleteRemoteOrLocalEvent(account, existing, opts)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      get().showToast(opts?.allowSeriesDelete ? 'Series deleted' : 'Event deleted', undefined, 2000)
      return 'deleted'
    } catch (err) {
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      if ((err as { code?: string })?.code === 'caldav_series_only') {
        return 'series_confirm_required'
      }
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not delete event: ${msg}`, undefined, 3800)
      return 'failed'
    }
  },

  updateCalendarEvent: async (eventId, edit) => {
    const existing = get().calendarEvents.find((e) => e.id === eventId)
    if (!existing) {
      get().showToast('That event is no longer on the calendar.', undefined, 3000)
      return false
    }
    if (get().isDemoMode) {
      set((state) => ({
        calendarEvents: state.calendarEvents.map((e) =>
          e.id === eventId
            ? {
                ...demoCalendarItem(
                  { ...DEMO_THREADS[0], accountId: e.accountId, accountColor: e.accountColor, accountIcon: e.accountIcon ?? 'home', accountEmail: e.accountEmail, accountName: e.calendarName },
                  e.id,
                  { ...edit, meetingUrl: e.meetingUrl }
                ),
                ...{ calendarId: e.calendarId, remoteId: e.remoteId, description: edit.description, attendees: e.attendees, source: e.source }
              }
            : e
        )
      }))
      get().showToast('Event updated', undefined, 2000)
      return true
    }
    try {
      const account = listAccounts().find((a) => a.id === existing.accountId)
      await updateRemoteOrLocalEvent(account, existing, edit)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      get().showToast('Event updated', undefined, 2000)
      return true
    } catch (err) {
      get().showToast(`Could not update the event: ${errorText(err)}`, undefined, 4000)
      return false
    }
  },

  inviteRevision: 0,

  respondToInvite: async (threadId, messageId, response) => {
    const invite = findInvite(threadId, messageId)
    const thread = get().threads.find((t) => t.id === threadId)
    if (!invite || !thread) return { ok: false, error: 'This invite is no longer available.' }
    const label = response === 'accepted' ? 'Accepted' : response === 'tentative' ? 'Replied maybe' : 'Declined'
    const mine = thread.accountEmail.trim().toLowerCase()
    const applied = (eventId?: string | null): ((inv: MobileInvite) => MobileInvite) => (inv) => ({
      ...inv,
      myResponse: response,
      status: response.toUpperCase(),
      calendarEventId: eventId || inv.calendarEventId,
      attendees: inv.attendees.map((a) =>
        a.email.trim().toLowerCase() === mine ? { ...a, status: response.toUpperCase() } : a
      )
    })
    if (get().isDemoMode) {
      const eventId = `demo-invite-${invite.uid}`
      patchInvite(threadId, messageId, applied(response === 'declined' ? null : eventId))
      const window = inviteWindow(invite)
      set((state) => {
        const rest = state.calendarEvents.filter((e) => e.id !== eventId)
        return {
          calendarEvents:
            response === 'declined'
              ? rest
              : [...rest, demoCalendarItem(thread, eventId, { title: invite.summary, ...window, allDay: invite.allDay, location: invite.location, meetingUrl: invite.meetingUrl })]
        }
      })
      get().showToast(`${label}: ${invite.summary}`, undefined, 2400)
      return { ok: true }
    }
    const ref = companionInviteRef(threadId, messageId)
    if (!ref) return { ok: false, error: NEEDS_DESKTOP }
    try {
      const { eventId } = await respondCompanionInvite(ref, response)
      patchInvite(threadId, messageId, applied(eventId))
      get().showToast(`${label}: ${invite.summary}`, undefined, 2400)
      // The desktop put the meeting on the calendar (or took it off): fetch that now
      forgetCompanionSyncToken(ref.account.id)
      void checkMailQuietly({ accountId: ref.account.id, companionOnly: true })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  removeCancelledInvite: async (threadId, messageId) => {
    const invite = findInvite(threadId, messageId)
    if (!invite) return { ok: false, error: 'This invite is no longer available.' }
    const removed = (inv: MobileInvite): MobileInvite => ({
      ...inv,
      removedFromCalendar: true,
      canRemoveCancelled: false,
      calendarEventId: undefined
    })
    const ownId = invite.calendarEventId
    if (get().isDemoMode) {
      patchInvite(threadId, messageId, removed)
      if (ownId) set((state) => ({ calendarEvents: state.calendarEvents.filter((e) => e.id !== ownId) }))
      get().showToast('Removed from your calendar', undefined, 2400)
      return { ok: true }
    }
    const ref = companionInviteRef(threadId, messageId)
    if (!ref) return { ok: false, error: NEEDS_DESKTOP }
    try {
      await removeCompanionCancelledInvite(ref)
      patchInvite(threadId, messageId, removed)
      if (ownId) deleteCalendarEventById(`comp|${ref.account.id}|${ownId}`)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      get().showToast('Removed from your calendar', undefined, 2400)
      void checkMailQuietly({ accountId: ref.account.id, companionOnly: true })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  proposeInviteNewTime: async (threadId, messageId, proposal) => {
    if (!(proposal.endAt > proposal.startAt)) return { ok: false, error: 'The end time must be after the start time.' }
    if (get().isDemoMode) {
      get().showToast('New time proposed to the organizer', undefined, 2600)
      return { ok: true }
    }
    const ref = companionInviteRef(threadId, messageId)
    if (!ref) return { ok: false, error: NEEDS_DESKTOP }
    try {
      const delivery = await proposeCompanionInviteTime(ref, proposal)
      get().showToast(
        delivery === 'email'
          ? 'New time emailed to the organizer, with the time attached'
          : 'New time proposed to the organizer',
        undefined,
        3000
      )
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  forwardInvite: async (threadId, messageId, payload) => {
    if (payload.to.length === 0) return { ok: false, error: 'Add at least one recipient.' }
    const sent = `Invite forwarded to ${payload.to.length === 1 ? payload.to[0] : `${payload.to.length} people`}`
    if (get().isDemoMode) {
      get().showToast(sent, undefined, 2600)
      return { ok: true }
    }
    const ref = companionInviteRef(threadId, messageId)
    if (!ref) return { ok: false, error: NEEDS_DESKTOP }
    try {
      await forwardCompanionInvite(ref, payload)
      get().showToast(sent, undefined, 2600)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  loadInviteConflicts: async (threadId, messageId) => {
    if (get().isDemoMode) return null
    const ref = companionInviteRef(threadId, messageId)
    if (!ref) return null
    try {
      return await fetchCompanionInviteConflicts(ref)
    } catch {
      // Offline or an older desktop: the card keeps the clashes found on this device
      return null
    }
  },

  addImplicitEvent: async (threadId) => {
    const thread = get().threads.find((t) => t.id === threadId)
    const found = thread?.implicitEvent
    if (!thread || !found) return { ok: false, error: 'No event was found in this conversation.' }
    if (found.addedEventId) return { ok: true }
    if (get().isDemoMode) {
      const startAt = Date.parse(found.startIso)
      const parsedEnd = found.endIso ? Date.parse(found.endIso) : NaN
      const eventId = `demo-found-${thread.id}`
      set((state) => ({
        calendarEvents: [
          ...state.calendarEvents.filter((e) => e.id !== eventId),
          demoCalendarItem(thread, eventId, {
            title: found.title,
            startAt,
            endAt: parsedEnd > startAt ? parsedEnd : startAt + 3_600_000,
            allDay: false,
            location: found.location
          })
        ]
      }))
      patchImplicitEvent(threadId, { ...found, addedEventId: eventId })
      get().showToast(`Added "${found.title}"`, undefined, 2400)
      return { ok: true }
    }
    const account = listAccounts().find((a) => a.id === thread.accountId)
    const prefix = account ? `${account.id}::` : ''
    if (!account || account.provider !== 'companion' || !threadId.startsWith(prefix)) {
      return { ok: false, error: NEEDS_DESKTOP }
    }
    try {
      const eventId = await createCompanionEventFromImplicit(account, threadId.slice(prefix.length))
      patchImplicitEvent(threadId, { ...found, addedEventId: eventId || 'added' })
      get().showToast(`Added "${found.title}"`, undefined, 2400)
      forgetCompanionSyncToken(account.id)
      void checkMailQuietly({ accountId: account.id, companionOnly: true })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  addIcsFeed: async (name, url, color = '#3B82F6') => {
    const trimmedUrl = url.trim().replace(/^webcal:/i, 'https:')
    if (!isPublicHttpsUrl(trimmedUrl)) {
      throw new Error('Enter an https:// or webcal:// .ics calendar URL on a public server.')
    }
    const id = `feed-${Date.now()}`
    const feedName = name.trim() || 'Subscribed Calendar'
    upsertCalendarFeed({
      id,
      name: feedName,
      url: trimmedUrl,
      color
    })
    const res = await syncAllCalendars()
    set({ calendarSyncErrors: res.errors })
    get().reloadFromDb()
    const feedErr = res.errors.find((e) => e.targetId === id)
    if (feedErr) {
      get().showToast(`Could not sync ${feedName}: ${feedErr.error}`, undefined, 4000)
    } else {
      get().showToast(`Subscribed to ${name.trim() || 'calendar feed'}`, undefined, 2400)
    }
  },

  removeIcsFeed: (feedId) => {
    deleteCalendarFeedById(feedId)
    get().reloadFromDb()
    get().showToast('Calendar feed removed', undefined, 2000)
  },

  dismissCalendarSyncErrors: () => {
    set({ calendarSyncErrors: [] })
  },

  setActiveFolder: (activeFolder) => {
    set({ activeFolder, openFolder: null, selectedThreadIds: [] })
    try {
      if (!get().isDemoMode) savePreference('activeFolder', activeFolder)
    } catch {
      // Ignore persistence error
    }
    refreshCounts()
  },

  openCustomFolder: (folder) => {
    void (async () => {
      set({
        openFolder: { id: folder.id, accountId: folder.accountId, name: folder.name },
        selectedThreadIds: []
      })
      if (get().isDemoMode) return
      // What is stored for the folder shows at once; the desktop's current listing follows
      get().reloadThreadsFromDb()
      await get().refreshOpenFolder()
    })()
  },

  refreshOpenFolder: async () => {
    const open = get().openFolder
    if (!open || get().isDemoMode) return
    const folder = get().folders.find((f) => f.id === open.id)
    if (!folder) return
    set({ isFolderLoading: true })
    try {
      await syncFolderContents(open.accountId, folder)
      get().reloadThreadsFromDb()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not load ${folderLeafName(folder)}: ${msg}`, undefined, 3600)
    } finally {
      set({ isFolderLoading: false })
    }
  },

  createFolder: async (accountId, name, parent) => {
    const clean = name.trim()
    const account = get().accounts.find((a) => a.id === accountId)
    if (!clean || !account) return false
    if (get().isDemoMode) {
      const fullName = parent ? `${parent.name}/${clean}` : clean
      if (get().folders.some((f) => f.accountId === accountId && f.name.toLowerCase() === fullName.toLowerCase())) {
        get().showToast(`A folder named "${clean}" already exists`, undefined, 2600)
        return false
      }
      set((state) => ({
        folders: [
          ...state.folders,
          {
            id: `${accountId}|${fullName}`,
            accountId,
            remoteId: fullName,
            name: fullName,
            path: fullName,
            role: 'custom',
            parentPath: parent ? parent.name : null,
            delimiter: '/',
            unreadCount: 0,
            totalCount: 0,
            color: null,
            sortOrder: state.folders.length,
            isPinned: false
          }
        ]
      }))
      get().showToast(`Created "${clean}"`, undefined, 2200)
      return true
    }
    try {
      await createCompanionFolder(account, clean, parent)
      replaceFoldersForAccount(account.id, await listCompanionFolders(account))
      forgetCompanionSyncToken(account.id)
      set({ folders: listFolders() })
      get().showToast(`Created "${clean}"`, undefined, 2200)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not create the folder: ${msg}`, undefined, 4000)
      return false
    }
  },

  renameFolder: async (folder, newName) => {
    const clean = newName.trim()
    const account = get().accounts.find((a) => a.id === folder.accountId)
    if (!clean || !account || clean === folderLeafName(folder)) return false
    const wasOpen = get().openFolder?.id === folder.id
    if (get().isDemoMode) {
      const fullName = folder.parentPath ? `${folder.parentPath}/${clean}` : clean
      const childPrefix = `${folder.name}/`
      const rename = (n: string | undefined): string | undefined =>
        n === folder.name ? fullName : n && n.startsWith(childPrefix) ? `${fullName}/${n.slice(childPrefix.length)}` : n
      set((state) => ({
        folders: state.folders.map((f) => {
          if (f.accountId !== folder.accountId) return f
          const next = rename(f.name)
          if (next === f.name) return f
          const nextName = next || f.name
          return {
            ...f,
            id: `${f.accountId}|${nextName}`,
            remoteId: nextName,
            name: nextName,
            path: nextName,
            parentPath: f.id === folder.id ? f.parentPath : rename(f.parentPath ?? undefined) ?? null
          }
        }),
        threads: state.threads.map((t) =>
          t.accountId === folder.accountId
            ? {
                ...t,
                folderName: rename(t.folderName),
                customFolders: t.customFolders?.map((n) => rename(n) || n),
                messages: t.messages.map((m) => ({ ...m, folderName: rename(m.folderName) }))
              }
            : t
        ),
        openFolder: wasOpen
          ? { id: `${folder.accountId}|${fullName}`, accountId: folder.accountId, name: fullName }
          : state.openFolder
      }))
      get().showToast(`Renamed to "${clean}"`, undefined, 2200)
      return true
    }
    try {
      const fullName = await renameCompanionFolder(account, folder, clean)
      const fresh = await listCompanionFolders(account)
      if (fullName) renameFolderLocally(account.id, folder.name, fullName, folder.delimiter)
      replaceFoldersForAccount(account.id, fresh)
      forgetCompanionSyncToken(account.id)
      const renamed = fullName ? fresh.find((f) => f.name === fullName) : undefined
      if (wasOpen && renamed) {
        set({ openFolder: { id: renamed.id, accountId: renamed.accountId, name: renamed.name } })
      }
      get().reloadThreadsFromDb()
      get().showToast(`Renamed to "${clean}"`, undefined, 2200)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not rename the folder: ${msg}`, undefined, 4000)
      return false
    }
  },

  deleteFolder: async (folder) => {
    const account = get().accounts.find((a) => a.id === folder.accountId)
    if (!account) return false
    const leaf = folderLeafName(folder)
    if (get().isDemoMode) {
      const childPrefix = `${folder.name}/`
      if (get().folders.some((f) => f.accountId === folder.accountId && f.name.startsWith(childPrefix))) {
        get().showToast('This folder contains other folders. Delete those first.', undefined, 3200)
        return false
      }
      set((state) => ({
        folders: state.folders.filter((f) => f.id !== folder.id),
        threads: state.threads.map((t) =>
          t.accountId === folder.accountId && (t.folderName === folder.name || t.customFolders?.includes(folder.name))
            ? {
                ...t,
                folderRole: t.folderRole === 'custom' ? 'archive' : t.folderRole,
                folderName: undefined,
                customFolders: t.customFolders?.filter((n) => n !== folder.name),
                messages: t.messages.map((m) =>
                  m.folderRole === 'custom' && m.folderName === folder.name
                    ? { ...m, folderRole: 'archive' as MobileFolderRole, folderName: undefined }
                    : m
                )
              }
            : t
        ),
        openFolder: state.openFolder?.id === folder.id ? null : state.openFolder,
        activeFolder: state.openFolder?.id === folder.id ? 'inbox' : state.activeFolder
      }))
      refreshCounts()
      get().showToast(`Deleted "${leaf}". Its mail is in Archive.`, undefined, 2800)
      return true
    }
    try {
      await deleteCompanionFolder(account, folder)
      // The desktop keeps the folder's mail (Archive, or the label taken off); the same is done here at once
      reconcileFolderThreads(account.id, folder.name, new Set())
      replaceFoldersForAccount(account.id, await listCompanionFolders(account))
      forgetCompanionSyncToken(account.id)
      if (get().openFolder?.id === folder.id) set({ openFolder: null, activeFolder: 'inbox' })
      get().reloadThreadsFromDb()
      get().showToast(`Deleted "${leaf}". Its mail was kept.`, undefined, 2800)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not delete the folder: ${msg}`, undefined, 4000)
      return false
    }
  },

  markSpam: (threadIds, spam) => {
    const { threads, accounts, isDemoMode } = get()
    const targets = threads.filter((t) => threadIds.includes(t.id))
    if (targets.length === 0) return
    const before = new Map(targets.map((t) => [t.id, t]))
    const folderRole = spam ? ('junk' as const) : ('inbox' as const)

    let decided: SenderRule[] = []
    let undo = (): void => {}
    let send = (): void => {}
    if (!isDemoMode) {
      // An account that syncs through the desktop is decided about there, which has its mail
      const onDesktop = (t: MobileThreadItem): boolean => accounts.some((a) => a.id === t.accountId && a.provider === 'companion')
      const here = decideThreadSenders(targets.filter((t) => !onDesktop(t)).map((t) => t.id), spam, true)
      const there = decideThreadSenders(targets.filter(onDesktop).map((t) => t.id), spam, false)
      decided = [...here.added, ...there.added]
      const queued = targets.map((t) =>
        enqueueThreadMove({ accountId: t.accountId, threadId: t.id, targetRole: folderRole, spam, holdMs: 2 * UNDO_SPAM_MS })
      )
      send = () => releaseQueuedMoves(queued.map((q) => q.queueId))
      undo = () => {
        for (const { queueId, snapshot } of queued) cancelQueuedMove(queueId, snapshot)
        undoDecision(here)
      }
    }
    set((s) => ({
      selectedThreadIds: [],
      threads: s.threads.map((t) => (before.has(t.id) ? { ...t, folderRole, folderName: undefined, customFolders: undefined } : t))
    }))
    refreshCounts()

    const flushKey = `spam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    get().showToast(
      spamNotice(spam, targets.length, decided),
      () => {
        cancelBackgroundFlush(flushKey)
        undo()
        set((s) => ({ threads: s.threads.map((t) => before.get(t.id) ?? t) }))
        refreshCounts()
      },
      UNDO_SPAM_MS
    )
    if (isDemoMode) return
    activeUndoFlushKey = flushKey
    scheduleBackgroundFlush(flushKey, UNDO_SPAM_MS + 100, () => {
      send()
      for (const accountId of new Set(targets.map((t) => t.accountId))) flushQueueWithErrorToast(accountId)
    })
  },

  moveThreadsToFolder: (threadIds, destination) => {
    const state = get()
    const idSet = new Set(threadIds)
    const targets = state.threads.filter((t) => idSet.has(t.id))
    const destAccount = state.accounts.find((a) => a.id === destination.accountId)
    if (targets.length === 0 || !destAccount) return
    if (destination.role === 'custom' && !destination.folderName?.trim()) return

    const label = destinationLabel(destination, destAccount.provider)
    const noun = (n: number): string => (n === 1 ? 'conversation' : `${n} conversations`)
    const refile = (t: MobileThreadItem): MobileThreadItem => {
      const hasNonSent = t.messages.some((m) => m.folderRole !== 'sent')
      return {
        ...t,
        folderRole: destination.role,
        folderName: destination.role === 'custom' ? destination.folderName : undefined,
        customFolders:
          destination.role === 'custom' && destination.folderName ? [destination.folderName] : undefined,
        messages: t.messages.map((m) =>
          hasNonSent && m.folderRole === 'sent'
            ? m
            : {
                ...m,
                folderRole: destination.role,
                folderName: destination.role === 'custom' ? destination.folderName : undefined
              }
        )
      }
    }

    if (state.isDemoMode) {
      const before = new Map(targets.map((t) => [t.id, t]))
      set((s) => ({
        selectedThreadIds: [],
        threads: s.threads.map((t) => {
          if (!before.has(t.id)) return t
          const moved = refile(t)
          return t.accountId === destAccount.id
            ? moved
            : {
                ...moved,
                accountId: destAccount.id,
                accountColor: destAccount.color,
                accountIcon: destAccount.icon,
                accountEmail: destAccount.email,
                accountName: destAccount.name
              }
        })
      }))
      refreshCounts()
      get().showToast(
        `Moved ${noun(targets.length)} to ${label}`,
        () => {
          set((s) => ({ threads: s.threads.map((t) => before.get(t.id) ?? t) }))
          refreshCounts()
        },
        UNDO_TRIAGE_MS
      )
      return
    }

    const accountById = new Map(state.accounts.map((a) => [a.id, a]))
    const sameAccount = targets.filter((t) => t.accountId === destAccount.id)
    const otherAccount = targets.filter((t) => t.accountId !== destAccount.id)
    let notMovable = 0

    // --- Within one account: applied here at once, queued for the server, undoable ---
    const undoSteps: Array<() => void> = []
    const moved: MobileThreadItem[] = []
    const affectedAccounts = new Set<string>()
    for (const t of sameAccount) {
      const account = accountById.get(t.accountId)
      if (!account) continue
      if (account.provider === 'companion') {
        const { queueId, snapshot } = enqueueThreadMove({
          accountId: t.accountId,
          threadId: t.id,
          targetRole: destination.role,
          targetFolderName: destination.folderName
        })
        undoSteps.push(() => cancelQueuedMove(queueId, snapshot as ThreadFolderSnapshot | null))
      } else if (destination.role === 'inbox' || destination.role === 'archive' || destination.role === 'trash') {
        // An account signed in on this device directly moves mail between these three folders
        const prevRole = t.folderRole
        const queueId = enqueueThreadMutation({
          accountId: t.accountId,
          threadId: t.id,
          action: destination.role === 'inbox' ? 'unarchive' : destination.role
        })
        undoSteps.push(() => cancelQueuedMutation(queueId, t.id, { folderRole: prevRole }))
      } else {
        notMovable += 1
        continue
      }
      moved.push(t)
      affectedAccounts.add(t.accountId)
    }

    // --- Into another account: carried out by the desktop both accounts are paired with ---
    const crossBySource = new Map<string, MobileThreadItem[]>()
    for (const t of otherAccount) {
      const source = accountById.get(t.accountId)
      if (
        !source ||
        source.provider !== 'companion' ||
        destAccount.provider !== 'companion' ||
        !source.imapHost ||
        source.imapHost !== destAccount.imapHost
      ) {
        notMovable += 1
        continue
      }
      const list = crossBySource.get(source.id) ?? []
      list.push(t)
      crossBySource.set(source.id, list)
    }
    const crossing = Array.from(crossBySource.values()).flat()

    if (moved.length === 0 && crossing.length === 0) {
      get().showToast(
        destination.role === 'custom' || destination.role === 'junk' || otherAccount.length > 0
          ? 'That move needs an account synced through EveryBox Desktop.'
          : 'Nothing was moved.',
        undefined,
        3600
      )
      return
    }

    const movedIds = new Set(moved.map((t) => t.id))
    const crossingIds = new Set(crossing.map((t) => t.id))
    const before = new Map(moved.map((t) => [t.id, t]))
    set((s) => ({
      selectedThreadIds: [],
      threads: s.threads
        .filter((t) => !crossingIds.has(t.id))
        .map((t) => (movedIds.has(t.id) ? refile(t) : t))
    }))
    refreshCounts()

    if (moved.length > 0) {
      const flushKey = `move-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const suffix = notMovable > 0 ? ` (${notMovable} could not be moved there)` : ''
      get().showToast(
        `Moved ${noun(moved.length)} to ${label}${suffix}`,
        () => {
          cancelBackgroundFlush(flushKey)
          for (const undo of undoSteps) undo()
          set((s) => ({ threads: s.threads.map((t) => before.get(t.id) ?? t) }))
          refreshCounts()
        },
        UNDO_TRIAGE_MS
      )
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        for (const accId of affectedAccounts) flushQueueWithErrorToast(accId)
      })
    }

    if (crossing.length > 0) {
      void (async () => {
        if (moved.length === 0) {
          get().showToast(`Moving ${noun(crossing.length)} to ${destAccount.name}…`, undefined, 6000)
        }
        try {
          let pending = false
          for (const [sourceId, list] of crossBySource) {
            const source = accountById.get(sourceId)
            if (!source) continue
            const res = await moveCompanionThreads({
              account: source,
              desktopThreadIds: list.map((t) => t.id.slice(t.id.indexOf('::') + 2)),
              folderRole: destination.role,
              folderName: destination.folderName,
              targetAccount: destAccount
            })
            pending = pending || res.pending
            // They now belong to the other account and come back under it with its next sync
            deleteThreadsLocally(list.map((t) => t.id))
            forgetCompanionSyncToken(source.id)
          }
          forgetCompanionSyncToken(destAccount.id)
          get().reloadThreadsFromDb()
          get().showToast(
            pending
              ? `Moving ${noun(crossing.length)} to ${destAccount.name} › ${label}. They appear there shortly.`
              : `Moved ${noun(crossing.length)} to ${destAccount.name} › ${label}`,
            undefined,
            3600
          )
          void checkMailQuietly({ accountId: destAccount.id, forceFull: true })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          get().reloadThreadsFromDb()
          get().showToast(`Could not move to ${destAccount.name}: ${msg}`, undefined, 4500)
        }
      })()
    }
  },

  setFocusAccount: (id) => {
    set({ focusAccountId: id, selectedThreadIds: [] })
    try {
      if (!get().isDemoMode) savePreference('focusAccountId', id === 'all' ? null : id)
    } catch {
      // Ignore persistence error
    }
    refreshCounts()
  },

  selectFocusAccount: (id) => {
    const prev = get().focusAccountId
    const next = prev === id && id !== 'all' ? 'all' : id
    get().setFocusAccount(next)
  },

  setCategory: (category) => {
    set({ category })
    try {
      if (!get().isDemoMode) savePreference('category', category)
    } catch {
      // Ignore persistence error
    }
  },

  setUnreadOnly: (unreadOnly) => {
    set({ unreadOnly })
    try {
      if (!get().isDemoMode) savePreference('unreadOnly', unreadOnly)
    } catch {
      // Ignore persistence error
    }
  },

  toggleThreadSelection: (threadId) =>
    set((state) => ({
      selectedThreadIds: state.selectedThreadIds.includes(threadId)
        ? state.selectedThreadIds.filter((id) => id !== threadId)
        : [...state.selectedThreadIds, threadId]
    })),

  clearSelection: () => set({ selectedThreadIds: [] }),

  selectAllThreads: (ids) => set({ selectedThreadIds: Array.from(new Set(ids)) }),

  connectImapAccount: async (input) => {
    const email = input.email.trim().toLowerCase()
    refuseConnected(email)
    const signIn = await checkImapSignIn(email, input)

    const accountId = `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    await setSecret(secretKeyForAccount(accountId), input.password)

    await connected({
      id: accountId,
      provider: 'imap',
      name: input.name.trim() || email.split('@')[0],
      email,
      ...signIn,
      color: input.color,
      icon: input.icon,
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'syncing'
    })
  },

  updateImapAccount: async (accountId, input) => {
    const account = listAccounts().find((a) => a.id === accountId)
    if (!account || account.provider !== 'imap') throw new Error('This account is no longer connected.')
    const key = secretKeyForAccount(accountId)
    const password = input.password || (await getSecret(key))
    if (!password) throw new Error('Enter the password.')
    // Saved only after it worked, so a mistake never breaks an account that does
    const signIn = await checkImapSignIn(account.email, { ...input, password })
    if (input.password) await setSecret(key, input.password)
    await connected({ ...account, ...signIn, isEnabled: true, syncStatus: 'syncing', lastError: undefined, syncError: undefined }, 'Saved')
  },

  connectOAuthAccount: async (input) => {
    const tokens = await signInWith(input.provider, input.clientId)
    const email = (tokens.email || `${input.provider}@user`).toLowerCase()
    const existing = listAccounts().find((a) => a.email.toLowerCase() === email)
    if (existing && existing.provider !== input.provider) refuseConnected(email)
    const account: StoredAccount = existing ?? {
      id: `acc-${input.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      provider: input.provider,
      name: input.name?.trim() || tokens.displayName || email.split('@')[0],
      email,
      color: input.color,
      icon: input.icon,
      signatureHtml: '',
      calendarEnabled: true,
      isEnabled: true,
      syncStatus: 'syncing'
    }
    await saveOAuthTokens(account.id, tokens)
    await connected(signedInAgain(account, input.clientId))
  },

  reconnectOAuthAccount: async (accountId) => {
    const account = listAccounts().find((a) => a.id === accountId)
    if (!account || (account.provider !== 'gmail' && account.provider !== 'microsoft')) {
      throw new Error('This account is no longer connected.')
    }
    const clientId = account.oauthClientId || (account.provider === 'gmail' ? DEFAULT_GOOGLE_ANDROID_CLIENT_ID : '')
    const tokens = await signInWith(account.provider, clientId)
    if (tokens.email && tokens.email.toLowerCase() !== account.email.toLowerCase()) {
      throw new Error(`You signed in as ${tokens.email}. Sign in as ${account.email} to reconnect this account.`)
    }
    await saveOAuthTokens(account.id, tokens)
    await connected(signedInAgain(account, clientId))
  },

  connectCompanionAccounts: async ({ baseUrl, credentials, accounts: desktopAccounts }) => {
    const synced: StoredAccount[] = []
    let skippedDirect = 0
    let skippedOtherDesktop = 0
    for (const { account: acc, state, existing } of await planCompanionAccounts(
      desktopAccounts,
      credentials.desktopId,
      listAccounts()
    )) {
      if (state === 'direct') {
        // Never duplicate an account already connected directly (Gmail / Microsoft / IMAP)
        skippedDirect += 1
        continue
      }
      if (state === 'other-desktop') {
        // Paired with a different desktop: never move it here unless the user removes it first
        skippedOtherDesktop += 1
        continue
      }

      const accountId =
        existing?.id || `acc-comp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      await saveCompanionToken(accountId, credentials)
      const stored: StoredAccount = {
        id: accountId,
        provider: 'companion',
        name: acc.name || acc.email.split('@')[0],
        email: acc.email,
        username: acc.id, // Desktop accountId
        imapHost: baseUrl, // Desktop Companion Bridge URL(s)
        color: acc.color || existing?.color || '#3B82F6',
        icon: (acc.icon as AccountIconId) || existing?.icon || 'briefcase',
        signatureHtml: existing?.signatureHtml || '',
        isEnabled: existing?.isEnabled ?? true,
        calendarEnabled: acc.calendarEnabled !== false,
        syncStatus: 'syncing'
      }
      upsertAccount(stored)
      setDesktopProvider(accountId, acc.provider)
      synced.push(stored)
    }

    get().reloadFromDb()
    set({ isSyncing: true })
    try {
      for (const stored of synced) {
        await syncSingleAccount(stored)
      }
      get().reloadFromDb()
      if (synced.length > 0) {
        const suffix =
          (skippedDirect > 0 ? ` (${skippedDirect} already connected directly)` : '') +
          (skippedOtherDesktop > 0 ? ` (${skippedOtherDesktop} paired with another desktop)` : '')
        get().showToast(
          `Synced ${synced.length} Desktop account${synced.length === 1 ? '' : 's'}${suffix}`,
          undefined,
          2800
        )
      } else if (skippedOtherDesktop > 0) {
        get().showToast('Selected accounts are paired with another desktop. Remove them first.', undefined, 2800)
      } else if (skippedDirect > 0) {
        get().showToast('Selected accounts are already connected directly on this phone', undefined, 2600)
      }
    } finally {
      set({ isSyncing: false })
    }
  },

  updateAccountAppearance: (accountId, patch) => {
    if (get().isDemoMode) {
      set((state) => ({
        accounts: state.accounts.map((a) =>
          a.id === accountId
            ? {
                ...a,
                name: patch.name?.trim() || a.name,
                color: patch.color ?? a.color,
                icon: patch.icon ?? a.icon
              }
            : a
        )
      }))
      return
    }
    dbUpdateAccountAppearance(accountId, patch)
    get().reloadFromDb()
  },

  toggleAccountEnabled: (accountId, enabled) => {
    if (get().isDemoMode) {
      set((state) => ({
        accounts: state.accounts.map((a) =>
          a.id === accountId ? { ...a, isEnabled: enabled } : a
        )
      }))
      return
    }
    setAccountEnabled(accountId, enabled)
    const updatedAccounts = listAccounts()
    syncWorkManagerSchedule(get().backgroundSyncEnabled, updatedAccounts)
    set({ accounts: updatedAccounts })
  },

  removeAccount: async (accountId) => {
    try {
      await deleteSecret(secretKeyForAccount(accountId))
      await forgetOAuthAccount(accountId)
      await deleteSecret(companionSecretKey(accountId))
    } catch {
      // Non-fatal if secret already absent
    }
    deleteAccountById(accountId)
    void import('./useWorkflowStore')
      .then(({ useWorkflowStore }) => useWorkflowStore.getState().removeAccountData(accountId))
      .catch(() => undefined)
    get().reloadFromDb()
    get().showToast('Account removed', undefined, 2200)
  },

  openStoredThread: (threadId) => {
    if (get().isDemoMode || get().threads.some((t) => t.id === threadId)) return
    set({ openedThreadId: threadId })
    get().reloadThreadsFromDb()
  },

  markThreadRead: (threadId, isRead) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    set((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, isRead } : t))
    }))
    if (!get().isDemoMode) {
      enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: isRead ? 'read' : 'unread'
      })
      // Flush only this account's queue quietly — never trigger a full multi-account sync
      scheduleBackgroundFlush(`read:${threadId}`, 300, () => {
        flushQueueWithErrorToast(prev.accountId)
      })
    }
    refreshCounts()
  },

  toggleStarThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const nextStarred = !prev.isStarred
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, isStarred: nextStarred } : t
      )
    }))
    if (!get().isDemoMode) {
      enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: nextStarred ? 'star' : 'unstar'
      })
      scheduleBackgroundFlush(`star:${threadId}`, 300, () => {
        flushQueueWithErrorToast(prev.accountId)
      })
    }
    refreshCounts()
  },

  archiveThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'archive' } : t
      ),
      selectedThreadIds: state.selectedThreadIds.filter((id) => id !== threadId)
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'archive'
      })
    }
    refreshCounts()

    // Showing the new toast immediately flushes any previous superseded undo action
    get().showToast(
      `Archived "${prev.subject.slice(0, 26)}${prev.subject.length > 26 ? '…' : ''}"`,
      () => {
        if (queueId) {
          cancelBackgroundFlush(`mut:${queueId}`)
          cancelQueuedMutation(queueId, threadId, { folderRole: prevRole })
        }
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === threadId ? { ...t, folderRole: prevRole } : t
          )
        }))
        refreshCounts()
      },
      UNDO_TRIAGE_MS
    )

    if (queueId) {
      const flushKey = `mut:${queueId}`
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        flushQueueWithErrorToast(prev.accountId)
      })
    }
  },

  unarchiveThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'inbox' } : t
      ),
      selectedThreadIds: state.selectedThreadIds.filter((id) => id !== threadId)
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'unarchive'
      })
    }
    refreshCounts()

    get().showToast(
      'Moved to Inbox',
      () => {
        if (queueId) {
          cancelBackgroundFlush(`mut:${queueId}`)
          cancelQueuedMutation(queueId, threadId, { folderRole: prevRole })
        }
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === threadId ? { ...t, folderRole: prevRole } : t
          )
        }))
        refreshCounts()
      },
      UNDO_TRIAGE_MS
    )

    if (queueId) {
      const flushKey = `mut:${queueId}`
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        flushQueueWithErrorToast(prev.accountId)
      })
    }
  },

  trashThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, folderRole: 'trash' } : t)),
      selectedThreadIds: state.selectedThreadIds.filter((id) => id !== threadId)
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'trash'
      })
    }
    refreshCounts()

    get().showToast(
      'Moved to Trash',
      () => {
        if (queueId) {
          cancelBackgroundFlush(`mut:${queueId}`)
          cancelQueuedMutation(queueId, threadId, { folderRole: prevRole })
        }
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === threadId ? { ...t, folderRole: prevRole } : t
          )
        }))
        refreshCounts()
      },
      UNDO_TRIAGE_MS
    )

    if (queueId) {
      const flushKey = `mut:${queueId}`
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        flushQueueWithErrorToast(prev.accountId)
      })
    }
  },

  deleteThreadPermanently: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    // Security boundary: permanent deletion is only allowed from Trash
    if (prev.folderRole !== 'trash') return
    // Not offered for Gmail, which empties its Trash by itself
    if (isGmailAccount(get().accounts.find((a) => a.id === prev.accountId))) return

    set((state) => ({
      threads: state.threads.filter((t) => t.id !== threadId),
      selectedThreadIds: state.selectedThreadIds.filter((id) => id !== threadId)
    }))

    if (!get().isDemoMode) {
      enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'delete'
      })
      flushQueueWithErrorToast(prev.accountId)
    }
    refreshCounts()
    get().showToast('Deleted permanently', undefined, 2400)
  },

  bulkThreadAction: (threadIds, action) => {
    const idSet = new Set(threadIds)
    const targets = get().threads.filter((t) => idSet.has(t.id))
    if (targets.length === 0) return

    const prevMap = new Map(
      targets.map((t) => [
        t.id,
        { folderRole: t.folderRole, isRead: t.isRead, isStarred: t.isStarred }
      ])
    )

    set((state) => ({
      selectedThreadIds: [],
      threads: state.threads.map((t) => {
        if (!idSet.has(t.id)) return t
        if (action === 'archive') return { ...t, folderRole: 'archive' }
        if (action === 'unarchive') return { ...t, folderRole: 'inbox' }
        if (action === 'trash') return { ...t, folderRole: 'trash' }
        if (action === 'read') return { ...t, isRead: true }
        if (action === 'unread') return { ...t, isRead: false }
        if (action === 'star') return { ...t, isStarred: true }
        return { ...t, isStarred: false }
      })
    }))

    const queued: Array<{ queueId: string; threadId: string; accountId: string }> = []
    const affectedAccounts = new Set<string>()
    if (!get().isDemoMode) {
      for (const t of targets) {
        const queueId = enqueueThreadMutation({
          accountId: t.accountId,
          threadId: t.id,
          action
        })
        queued.push({ queueId, threadId: t.id, accountId: t.accountId })
        affectedAccounts.add(t.accountId)
      }
    }
    refreshCounts()

    const n = targets.length
    const noun = n === 1 ? 'conversation' : 'conversations'
    const message =
      action === 'archive'
        ? `Archived ${n} ${noun}`
        : action === 'unarchive'
          ? `Moved ${n} ${noun} to Inbox`
          : action === 'trash'
            ? `Moved ${n} ${noun} to Trash`
            : action === 'read'
              ? `Marked ${n} ${noun} as read`
              : action === 'unread'
                ? `Marked ${n} ${noun} as unread`
                : action === 'star'
                  ? `Starred ${n} ${noun}`
                  : `Removed star from ${n} ${noun}`

    const bulkKey = `bulk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

    get().showToast(
      message,
      () => {
        cancelBackgroundFlush(bulkKey)
        for (const item of queued) {
          const restore = prevMap.get(item.threadId)
          if (restore) {
            cancelQueuedMutation(item.queueId, item.threadId, restore)
          }
        }
        set((state) => ({
          threads: state.threads.map((t) => {
            const restore = prevMap.get(t.id)
            return restore ? { ...t, ...restore } : t
          })
        }))
        refreshCounts()
      },
      UNDO_TRIAGE_MS
    )

    if (affectedAccounts.size > 0) {
      activeUndoFlushKey = bulkKey
      scheduleBackgroundFlush(bulkKey, UNDO_TRIAGE_MS + 100, () => {
        for (const accId of affectedAccounts) {
          flushQueueWithErrorToast(accId)
        }
      })
    }
  },

  saveLocalDraft: (draft) => {
    if (get().isDemoMode) {
      const saved: StoredDraft = { ...draft, updatedAt: Date.now() }
      set((state) => ({
        drafts: [saved, ...state.drafts.filter((d) => d.id !== draft.id)]
      }))
      refreshCounts()
      return
    }
    saveDraft(draft)
    set({ drafts: listDrafts() })
    refreshCounts()
  },

  deleteLocalDraft: (draftId, opts) => {
    if (!opts?.preserveSchedulingHolds && draftId) {
      void import('./useWorkflowStore')
        .then(({ useWorkflowStore }) => {
          const wf = useWorkflowStore.getState()
          const draftHolds = wf.listDraftSchedulingHolds(draftId)
          if (draftHolds.length > 0) {
            return Promise.allSettled(draftHolds.map((b) => wf.releaseSchedulingHolds(b.id)))
          }
          return undefined
        })
        .catch(() => undefined)
    }
    if (get().isDemoMode) {
      set((state) => ({
        drafts: state.drafts.filter((d) => d.id !== draftId)
      }))
      refreshCounts()
      return
    }
    deleteDraft(draftId)
    set({ drafts: listDrafts() })
    refreshCounts()
  },

  sendReplyWithUndo: (threadId, recipients, body, opts) => {
    const prev = get().threads.find((t) => t.id === threadId)
    const trimmed = body.trim()
    if (!prev || !trimmed) return
    const snapshot = { ...prev, messages: [...prev.messages] }
    const sentAt = Date.now()
    const { dateFmt, timeFmt } = getDateFormatContext()
    const newMsgId = `m-sent-${sentAt}`
    const senderAcc = get().accounts.find((a) => a.id === prev.accountId)
    const fromName = senderAcc?.name || 'You'
    const isScheduled = typeof opts?.sendAfter === 'number' && opts.sendAfter > Date.now()

    if (!isScheduled) {
      set((state) => ({
        threads: state.threads.map((t) =>
          t.id === threadId
            ? {
                ...t,
                isRead: true,
                isReplied: true,
                messageCount: t.messageCount + 1,
                snippet: `You: ${trimmed.replace(/\s+/g, ' ').slice(0, 90)}`,
                timeLabel: 'Just now',
                aiDrafts: undefined,
                messages: [
                  ...t.messages,
                  {
                    id: newMsgId,
                    fromName,
                    fromEmail: t.accountEmail,
                    initials: fromName.slice(0, 2).toUpperCase(),
                    toLabel: `to ${recipients.map((r) => r.name).join(', ')}`,
                    toAddresses: recipients,
                    timeLabel: timeFmt.format(sentAt),
                    dateLabel: dateFmt.format(sentAt),
                    snippet: trimmed.slice(0, 80),
                    body: trimmed,
                    isSelf: true
                  }
                ]
              }
            : t
        )
      }))
    }

    const sendKey = `send-reply-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    // Independent per-send timer so rapid-fire sends never cancel each other
    scheduleBackgroundFlush(sendKey, 4500, () => {
      if (opts?.draftId) {
        get().deleteLocalDraft(opts.draftId, { preserveSchedulingHolds: true })
      }
      if (get().isDemoMode) return
      enqueueSendEmail({
        accountId: prev.accountId,
        to: recipients.map((r) => r.email),
        cc: parseRecipientList(opts?.cc),
        bcc: parseRecipientList(opts?.bcc),
        subject: prev.subject.toLowerCase().startsWith('re:')
          ? prev.subject
          : `Re: ${prev.subject}`,
        bodyText: trimmed,
        inReplyTo: opts?.inReplyTo,
        references: opts?.references,
        threadId: opts?.gmailThreadId ? `${prev.accountId}::${opts.gmailThreadId}` : prev.id,
        sendAfter: opts?.sendAfter
      })
      if (!isScheduled) {
        flushQueueWithErrorToast(prev.accountId)
      }
    })

    const addresses = recipients.map((r) => r.email).join(', ')
    get().showToast(
      isScheduled ? `Scheduled reply to ${addresses}` : `Sending reply to ${addresses}…`,
      () => {
        cancelBackgroundFlush(sendKey)
        if (!isScheduled) {
          set((state) => ({
            threads: state.threads.map((t) => (t.id === threadId ? snapshot : t))
          }))
        }
      },
      4500
    )
  },

  sendComposedEmailWithUndo: ({
    accountId,
    to,
    subject,
    body,
    scheduledLabel,
    inReplyTo,
    references,
    gmailThreadId,
    cc,
    bcc,
    sendAfter,
    draftId,
    attachments,
    sourceDraft,
    schedulingHoldBatchIds
  }) => {
    const draftKey = sourceDraft?.messageId
    if (draftKey && get().draftSends[draftKey]) {
      get().showToast('This draft is already being sent.', undefined, 3000)
      return
    }
    const setDraftWaiting = (waiting: boolean): void => {
      if (!draftKey) return
      if (!waiting) draftSendUndos.delete(draftKey)
      const { [draftKey]: _, ...others } = get().draftSends
      set({ draftSends: waiting ? { ...others, [draftKey]: 'waiting' } : others })
    }
    const label = scheduledLabel
      ? `Scheduled for ${scheduledLabel}`
      : `Sending to ${to || 'recipient'}…`

    const sendKey = `send-compose-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const recipients = recipientsIn(to)
    const isScheduled = typeof sendAfter === 'number' && sendAfter > Date.now()
    // An account that sends through the desktop hands a scheduled message over straight away: the
    // computer keeps it and sends it on time even if this phone is off. Other accounts wait here.
    const heldByDesktop = isScheduled && get().accounts.find((a) => a.id === accountId)?.provider === 'companion'
    const files = attachments ?? []

    // Optimistically remove a standalone synced draft from Drafts while sending, restoring it on Undo
    const draftThreadSnapshot = sourceDraft
      ? get().threads.find((t) => t.id === sourceDraft.threadId)
      : undefined
    const removedDraftThread =
      draftThreadSnapshot && draftThreadSnapshot.folderRole === 'drafts' && draftThreadSnapshot.messageCount <= 1
        ? draftThreadSnapshot
        : undefined
    if (removedDraftThread) {
      set((state) => ({
        threads: state.threads.filter((t) => t.id !== removedDraftThread.id),
        selectedThreadIds: state.selectedThreadIds.filter((id) => id !== removedDraftThread.id)
      }))
      refreshCounts()
    }

    scheduleBackgroundFlush(sendKey, 4500, () => {
      setDraftWaiting(false)
      if (draftId) {
        get().deleteLocalDraft(draftId, { preserveSchedulingHolds: true })
      }
      if (get().isDemoMode || recipients.length === 0) {
        if (schedulingHoldBatchIds && schedulingHoldBatchIds.length > 0 && recipients.length > 0 && !isScheduled) {
          void import('./useWorkflowStore')
            .then(({ useWorkflowStore }) =>
              useWorkflowStore.getState().finalizeSchedulingHoldsOnSend({
                batchIds: schedulingHoldBatchIds,
                accountId,
                threadId: gmailThreadId ? `${accountId}::${gmailThreadId}` : null,
                subject: subject || '(No subject)',
                recipients: [...recipients, ...(parseRecipientList(cc) || [])],
                sentAt: Date.now()
              })
            )
            .catch(() => undefined)
        }
        discardPickedFiles(files)
        return
      }
      const queueId = enqueueSendEmail({
        ...(files.length > 0 ? { attachments: files } : {}),
        ...(heldByDesktop ? { scheduleAt: sendAfter } : {}),
        ...(sourceDraft ? { sourceDraft } : {}),
        ...(schedulingHoldBatchIds && schedulingHoldBatchIds.length > 0 ? { schedulingHoldBatchIds } : {}),
        accountId,
        to: recipients,
        cc: parseRecipientList(cc),
        bcc: parseRecipientList(bcc),
        subject: subject || '(No subject)',
        bodyText: body,
        inReplyTo,
        references,
        threadId: gmailThreadId ? `${accountId}::${gmailThreadId}` : undefined,
        sendAfter: heldByDesktop ? undefined : sendAfter
      })
      // Keep holds bound to the queued/scheduled outbox item until syncCoordinator delivers it.
      // This avoids premature finalization on scheduled sends and prevents companion refreshFromDesktop()
      // from dropping in-flight desktop-origin holds before /send completes.
      if (schedulingHoldBatchIds && schedulingHoldBatchIds.length > 0) {
        const pendingKey = isScheduled ? `scheduled:${queueId}` : `outbox:${queueId}`
        void import('./useWorkflowStore')
          .then(({ useWorkflowStore }) =>
            useWorkflowStore
              .getState()
              .rebindDraftSchedulingHolds(
                schedulingHoldBatchIds,
                accountId,
                pendingKey,
                subject || '(No subject)',
                [...recipients, ...(parseRecipientList(cc) || [])]
              )
          )
          .catch(() => undefined)
      }
      set(outbox())
      if (!isScheduled || heldByDesktop) {
        flushQueueWithErrorToast(accountId)
      }
    })

    const undo = (): void => {
      cancelBackgroundFlush(sendKey)
      setDraftWaiting(false)
      discardPickedFiles(files)
      if (removedDraftThread) {
        set((state) => ({
          threads: state.threads.some((t) => t.id === removedDraftThread.id)
            ? state.threads
            : [removedDraftThread, ...state.threads]
        }))
        refreshCounts()
      } else {
        // Preserve the cancelled message and any tentative holds back in Drafts instead of silently deleting them
        const restoreDraftId = draftId || `draft-undo-${Date.now()}`
        get().saveLocalDraft({
          id: restoreDraftId,
          accountId,
          threadId: gmailThreadId ? `${accountId}::${gmailThreadId}` : null,
          mode: inReplyTo ? 'Reply' : null,
          toText: to,
          ccText: Array.isArray(cc) ? cc.join(', ') : (cc ?? ''),
          bccText: Array.isArray(bcc) ? bcc.join(', ') : (bcc ?? ''),
          subject: subject || '',
          bodyText: body,
          inReplyTo: inReplyTo ?? null,
          referencesHeader: references ?? null
        })
        if (schedulingHoldBatchIds && schedulingHoldBatchIds.length > 0) {
          void import('./useWorkflowStore')
            .then(({ useWorkflowStore }) =>
              useWorkflowStore
                .getState()
                .rebindDraftSchedulingHolds(
                  schedulingHoldBatchIds,
                  accountId,
                  restoreDraftId,
                  subject || '',
                  [...recipients, ...(parseRecipientList(cc) || [])]
                )
            )
            .catch(() => undefined)
        }
        get().showToast('Send cancelled — saved to Drafts', undefined, 3200)
      }
    }
    get().showToast(label, undo, 4500)
    if (draftKey) {
      draftSendUndos.set(draftKey, undo)
      setDraftWaiting(true)
    }
  },

  undoDraftSend: (messageId) => {
    draftSendUndos.get(messageId)?.()
    get().dismissToast()
  },

  retryFailedSend: (id) => {
    const failed = get().failedSends.find((f) => f.id === id)
    if (failed && !get().accounts.find((a) => a.id === failed.message.accountId)?.isEnabled) {
      get().showToast('Turn this account on in Settings, then try again.', undefined, 3600)
      return
    }
    if (failed && retryFailedSend(id)) {
      get().showToast(`Sending again to ${failed.message.to.join(', ')}…`, undefined, 3000)
      flushQueueWithErrorToast(failed.message.accountId)
    }
    set({ ...outbox() })
  },

  editFailedSend: (id) => {
    const failed = get().failedSends.find((f) => f.id === id)
    if (!failed) return null
    const { message } = failed
    // The text is safe as a draft before the failed message is taken away
    const draftId = `draft-${id}`
    get().saveLocalDraft({
      id: draftId,
      accountId: message.accountId,
      threadId: message.threadId ?? null,
      mode: message.inReplyTo ? 'Reply' : null,
      toText: message.to.join(', '),
      ccText: message.cc?.join(', ') ?? '',
      bccText: message.bcc?.join(', ') ?? '',
      subject: message.subject,
      bodyText: message.bodyText,
      inReplyTo: message.inReplyTo ?? null,
      referencesHeader: message.references ?? null
    })
    if (message.schedulingHoldBatchIds && message.schedulingHoldBatchIds.length > 0) {
      void import('./useWorkflowStore')
        .then(({ useWorkflowStore }) =>
          useWorkflowStore
            .getState()
            .rebindDraftSchedulingHolds(
              message.schedulingHoldBatchIds!,
              message.accountId,
              draftId,
              message.subject,
              [...message.to, ...(message.cc || [])]
            )
        )
        .catch(() => undefined)
    }
    removeFailedSend(id)
    set({ ...outbox() })
    offerCompose({ attachments: message.attachments, keepAttachments: message.sourceDraft?.keepAttachments })
    return {
      draftId,
      ...(message.sourceDraft
        ? { sourceDraftThreadId: message.sourceDraft.threadId, sourceDraftMessageId: message.sourceDraft.messageId }
        : {})
    }
  },

  deleteFailedSend: (id) => {
    const failed = get().failedSends.find((f) => f.id === id)
    if (failed && removeFailedSend(id)) {
      discardPickedFiles(failed.message.attachments ?? [])
      if (!failed.maybeSent && failed.message.schedulingHoldBatchIds && failed.message.schedulingHoldBatchIds.length > 0) {
        const holdIds = failed.message.schedulingHoldBatchIds
        void import('./useWorkflowStore')
          .then(({ useWorkflowStore }) =>
            Promise.allSettled(holdIds.map((hid) => useWorkflowStore.getState().releaseSchedulingHolds(hid)))
          )
          .catch(() => undefined)
      }
    }
    set({ ...outbox() })
  },

  showToast: (message, onUndo, durationMs = 5000) => {
    // Replacing an undoable toast means the previous action can no longer be undone: flush it now
    flushSupersededUndo()
    if (toastTimeout) clearTimeout(toastTimeout)
    const id = ++toastSeq
    set({ toast: { id, message, onUndo, durationMs } })
    toastTimeout = setTimeout(() => {
      set((state) => (state.toast?.id === id ? { toast: null } : state))
    }, durationMs)
  },

  dismissToast: () => {
    flushSupersededUndo()
    if (toastTimeout) clearTimeout(toastTimeout)
    set({ toast: null })
  },

  triggerUndo: () => {
    const current = get().toast
    if (toastTimeout) clearTimeout(toastTimeout)
    set({ toast: null })
    current?.onUndo?.()
  },

  triggerSync: async () => {
    if (get().isSyncing) return
    if (get().isDemoMode) {
      set({ isSyncing: true })
      setTimeout(() => {
        set({ isSyncing: false })
        get().showToast(`All ${get().accounts.length} demo accounts up to date`, undefined, 2200)
      }, 500)
      return
    }

    set({ isSyncing: true })
    try {
      let mailHadErrors = false
      const calPromise = syncCalendarsQuietly({ showErrorToast: () => !mailHadErrors })

      const res = await syncAllAccounts({ forceFull: true })
      get().reloadThreadsFromDb()
      // The open custom folder is read on request, so a manual sync reads it again too
      if (get().openFolder) await get().refreshOpenFolder()
      if (res.errors.length > 0) {
        mailHadErrors = true
        get().showToast(`Sync issue: ${res.errors[0]}`, undefined, 3600)
      }
      // Do not block ending the mail spinner on external ICS calendar feeds
      void calPromise
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Sync failed: ${msg}`, undefined, 3600)
    } finally {
      set({ isSyncing: false })
    }
  },

  triggerCalendarSync: async () => {
    if (get().isCalendarSyncing) return
    if (get().isDemoMode) {
      set({ isCalendarSyncing: true })
      setTimeout(() => {
        set({ isCalendarSyncing: false })
        get().showToast('Demo calendar up to date', undefined, 2200)
      }, 400)
      return
    }

    set({ isCalendarSyncing: true })
    try {
      await Promise.all([
        syncCalendarsQuietly({ force: true, showErrorToast: () => true }),
        checkMailQuietly({ forceFull: true, companionOnly: true })
      ])
      if (!get().isDemoMode) {
        set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      }
    } finally {
      set({ isCalendarSyncing: false })
    }
  }
}})

try {
  if (typeof subscribeSyncProgress === 'function') {
    subscribeSyncProgress(() => {
      const state = useMobileStore.getState()
      if (state.initialized && !state.isDemoMode) {
        state.reloadThreadsFromDb()
      }
    })
  }
} catch {
  // Partial test mock without subscribeSyncProgress
}

/** The day weeks start on, 0 (Sunday) to 6 (Saturday): the setting, or the device's region. */
export function useFirstDayOfWeek(): number {
  const setting = useMobileStore((s) => s.firstDayOfWeek)
  return resolveFirstDay(setting, systemFirstDay())
}

export function systemFirstDay(): number {
  return getSystemFirstDayOfWeek() ?? firstDayForLocale()
}

/** The locale for hour labels; undefined is the device's own. */
export function useHourLabelLocale(): string | undefined {
  return useMobileStore((s) => (s.hourLabels === 'us' ? 'en-US' : undefined))
}
