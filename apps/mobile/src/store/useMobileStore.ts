import { PermissionsAndroid } from 'react-native'
import { create } from 'zustand'
import type {
  AccountIconId,
  AccountRowStyle,
  InboxCategory,
  ThemeId
} from '@everybox/shared'
import {
  DEMO_ACCOUNTS,
  DEMO_CALENDAR_EVENTS,
  DEMO_THREADS,
  type MobileCalendarItem,
  type MobileFolderRole,
  type MobileFolderView,
  type MobileThreadItem
} from '../data/demoData'
import {
  configureBackgroundSync,
  deleteSecret,
  ensureNotificationChannels,
  mailCheckFinished,
  setInstantNotifications,
  setSecret,
  testImapConnection
} from '../../modules/everybox-mail-native/src'
import {
  forgetOAuthAccount,
  saveOAuthTokens,
  signInWithGooglePkce,
  signInWithMicrosoftPkce
} from '../sync/oauthClients'
import {
  cancelQueuedMutation,
  deleteAccountById,
  deleteCalendarEventById,
  deleteCalendarFeedById,
  deleteDraft,
  discardFailedQueueItem,
  enqueueSendEmail,
  enqueueThreadMove,
  enqueueThreadMutation,
  getKvSetting,
  getLatestExternalSenderEmail,
  listAccountFolders,
  listAccounts,
  listCalendarFeeds,
  listDrafts,
  listFailedQueueItems,
  loadCalendarEventsForUi,
  loadFolderCounts,
  loadSavedPreferences,
  loadThreadsForCustomFolder,
  loadThreadsForUi,
  loadUnreadCountsByAccount,
  openMobileDb,
  retryFailedQueueItem,
  saveDraft,
  savePreference,
  setAccountEnabled,
  setKvSetting,
  updateAccountAppearance as dbUpdateAccountAppearance,
  upsertAccount,
  upsertCalendarFeed,
  type OfflineQueueItem,
  type StoredAccount,
  type StoredCalendarFeed,
  type StoredCustomFolder,
  type StoredDraft
} from '../db/mobileDatabase'
import {
  createRemoteOrLocalEvent,
  deleteRemoteOrLocalEvent,
  isPublicHttpsUrl,
  syncAllCalendars
} from '../sync/calendarSync'
import {
  companionSecretKey,
  planCompanionAccounts,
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
  fetchCustomFolderMessages,
  flushAccountQueue,
  secretKeyForAccount,
  syncAllAccounts,
  syncSingleAccount
} from '../sync/syncCoordinator'

export interface UndoToastState {
  id: number
  message: string
  durationMs: number
  onUndo?: () => void
}

export interface ConnectImapInput {
  name: string
  email: string
  username?: string
  password: string
  color: string
  icon: AccountIconId
  imapHost: string
  imapPort: number
  imapSecure: boolean
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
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
}

function parseRecipientList(input?: string | string[]): string[] | undefined {
  if (!input) return undefined
  const raw = Array.isArray(input) ? input : input.split(/[,;\s]+/)
  const parsed = raw.map((s) => s.trim()).filter((s) => s.includes('@'))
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
    counts[t.folderRole] += 1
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
  backgroundSyncEnabled: boolean
  instantNotificationsEnabled: boolean
  smartIntentBarEnabled: boolean
  aiConfig: MobileAiConfig
  activeFolder: MobileFolderView
  focusAccountId: string | 'all'
  category: InboxCategory
  unreadOnly: boolean
  unreadCountsByAccount: Record<string, number>
  folderCounts: Record<MobileFolderView, number>
  selectedThreadIds: string[]
  drafts: StoredDraft[]
  accounts: StoredAccount[]
  threads: MobileThreadItem[]
  failedQueueItems: OfflineQueueItem[]
  customFolders: StoredCustomFolder[]
  activeCustomFolder: StoredCustomFolder | null
  customFolderThreads: MobileThreadItem[]
  isLoadingCustomFolder: boolean
  calendarEvents: MobileCalendarItem[]
  calendarFeeds: StoredCalendarFeed[]
  isSyncing: boolean
  toast: UndoToastState | null

  initApp: () => Promise<void>
  reloadFromDb: () => void
  reloadThreadsFromDb: () => void
  reloadAccountStatusFromDb: () => void
  enterDemoMode: () => void
  exitDemoMode: () => void
  setThemeId: (id: ThemeId) => void
  setRowStyle: (style: AccountRowStyle) => void
  setBackgroundSyncEnabled: (enabled: boolean) => void
  setInstantNotificationsEnabled: (enabled: boolean) => void
  setSmartIntentBarEnabled: (enabled: boolean) => void
  setAiConfig: (patch: Partial<MobileAiConfig>) => void
  setActiveFolder: (folder: MobileFolderView) => void
  openCustomFolder: (folder: StoredCustomFolder) => Promise<void>
  refreshActiveCustomFolder: () => Promise<void>
  setFocusAccount: (id: string | 'all') => void
  selectFocusAccount: (id: string | 'all') => void
  setCategory: (category: InboxCategory) => void
  setUnreadOnly: (unreadOnly: boolean) => void
  toggleThreadSelection: (threadId: string) => void
  clearSelection: () => void
  selectAllThreads: (ids: string[]) => void
  connectImapAccount: (input: ConnectImapInput) => Promise<void>
  connectOAuthAccount: (input: ConnectOAuthInput) => Promise<void>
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
  }) => Promise<void>
  deleteCalendarEvent: (eventId: string) => Promise<void>
  addIcsFeed: (name: string, url: string, color?: string) => Promise<void>
  removeIcsFeed: (feedId: string) => void
  markThreadRead: (threadId: string, isRead: boolean) => void
  toggleStarThread: (threadId: string) => void
  archiveThread: (threadId: string) => void
  unarchiveThread: (threadId: string) => void
  trashThread: (threadId: string) => void
  moveThreadToFolder: (
    threadId: string,
    target: {
      folderRole: MobileFolderRole
      customFolderId?: string | null
      folderName: string
    }
  ) => void
  deleteThreadPermanently: (threadId: string) => void
  retryFailedAction: (queueId: string) => Promise<void>
  discardFailedAction: (queueId: string) => void
  bulkThreadAction: (threadIds: string[], action: BulkThreadAction) => void
  saveLocalDraft: (draft: Omit<StoredDraft, 'updatedAt'>) => void
  deleteLocalDraft: (draftId: string) => void
  sendReplyWithUndo: (
    threadId: string,
    recipientName: string,
    body: string,
    opts?: SendReplyOptions
  ) => void
  sendComposedEmailWithUndo: (opts: SendComposedEmailInput) => void
  showToast: (message: string, onUndo?: () => void, durationMs?: number) => void
  dismissToast: () => void
  triggerUndo: () => void
  triggerSync: () => Promise<void>
}

let toastSeq = 1
let toastTimeout: ReturnType<typeof setTimeout> | null = null
const pendingFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
const pendingFlushFns = new Map<string, () => void>()
let activeUndoFlushKey: string | null = null
let lastWorkManagerSig: string | null = null
let lastCalendarSyncAt = 0
const CALENDAR_SYNC_COOLDOWN_MS = 5 * 60_000
const UNDO_TRIAGE_MS = 3500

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
export async function checkMailQuietly(opts: {
  accountId?: string
  polledOnly?: boolean
  forceFull?: boolean
  /** Set when the native side started the check and waits to hear that it is over */
  checkId?: number
}): Promise<void> {
  try {
    const synced = await checkMail(opts)
    const state = useMobileStore.getState()
    if (state.initialized && !state.isDemoMode) {
      if (synced > 0) {
        state.reloadThreadsFromDb()
      } else {
        state.reloadAccountStatusFromDb()
      }
    }
  } finally {
    if (opts.checkId) mailCheckFinished(opts.checkId)
  }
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

  const safeListFailedQueue = (): OfflineQueueItem[] => {
    try {
      return typeof listFailedQueueItems === 'function' ? listFailedQueueItems() : []
    } catch {
      return []
    }
  }

  const safeListCustomFolders = (): StoredCustomFolder[] => {
    try {
      return typeof listAccountFolders === 'function' ? listAccountFolders() : []
    } catch {
      return []
    }
  }

  const findThreadById = (threadId: string): MobileThreadItem | undefined => {
    const state = get()
    return (
      state.threads.find((t) => t.id === threadId) ??
      state.customFolderThreads.find((t) => t.id === threadId)
    )
  }

  const flushQueueWithErrorToast = (accountId: string): void => {
    void flushAccountQueue(accountId)
      .then((result) => {
        get().reloadAccountStatusFromDb()
        if (result.errors.length > 0) {
          get().showToast(`Action failed: ${result.errors[0]}`, undefined, 4500)
        }
      })
      .catch((err) => {
        get().reloadAccountStatusFromDb()
        const msg = err instanceof Error ? err.message : String(err)
        get().showToast(`Action failed: ${msg}`, undefined, 4500)
      })
  }

  return {
  initialized: false,
  isDemoMode: false,
  themeId: 'dark',
  rowStyle: 'gradient',
  backgroundSyncEnabled: true,
  instantNotificationsEnabled: false,
  smartIntentBarEnabled: true,
  aiConfig: DEFAULT_AI_CONFIG,
  activeFolder: 'inbox',
  focusAccountId: 'all',
  category: 'all',
  unreadOnly: false,
  unreadCountsByAccount: {},
  folderCounts: { ...EMPTY_FOLDER_COUNTS },
  selectedThreadIds: [],
  drafts: [],
  accounts: [],
  threads: [],
  failedQueueItems: [],
  customFolders: [],
  activeCustomFolder: null,
  customFolderThreads: [],
  isLoadingCustomFolder: false,
  calendarEvents: [],
  calendarFeeds: [],
  isSyncing: false,
  toast: null,

  initApp: async () => {
    if (get().initialized) return
    void ensureNotificationChannels()
    try {
      await openMobileDb()
      const prefs = loadSavedPreferences()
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
      if (storedAccounts.length > 0) {
        const restoredFocus: string | 'all' =
          prefs.focusAccountId && storedAccounts.some((a) => a.id === prefs.focusAccountId)
            ? prefs.focusAccountId
            : 'all'
        const storedThreads = loadThreadsForUi(storedAccounts)
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(restoredFocus === 'all' ? null : restoredFocus)
        const failedQueueItems = safeListFailedQueue()
        const customFolders = safeListCustomFolders()
        syncWorkManagerSchedule(bgEnabled, storedAccounts)
        void setInstantNotifications(instantEnabled)
        set({
          initialized: true,
          isDemoMode: false,
          themeId: prefs.themeId,
          rowStyle: prefs.rowStyle,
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
          accounts: storedAccounts,
          threads: storedThreads,
          failedQueueItems,
          customFolders,
          activeCustomFolder: null,
          customFolderThreads: [],
          calendarEvents: storedEvents,
          calendarFeeds: feeds
        })
        // Quiet initial sync so launching the app never flashes a spinner or "Synced" toast
        void checkMailQuietly({ forceFull: true })
        void syncAllCalendars()
          .then((n) => {
            lastCalendarSyncAt = Date.now()
            if (n > 0 && !get().isDemoMode) {
              const accs = listAccounts()
              set({ calendarEvents: loadCalendarEventsForUi(accs) })
            }
          })
          .catch(() => {})
      } else {
        set({
          initialized: true,
          isDemoMode: false,
          themeId: prefs.themeId,
          rowStyle: prefs.rowStyle,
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
      focusAccountId: 'all',
      unreadOnly: false,
      selectedThreadIds: [],
      drafts: [],
      accounts: DEMO_ACCOUNTS,
      threads: DEMO_THREADS,
      failedQueueItems: [],
      customFolders: [],
      activeCustomFolder: null,
      customFolderThreads: [],
      isLoadingCustomFolder: false,
      unreadCountsByAccount: computeDemoUnreadCounts(DEMO_THREADS),
      folderCounts: computeDemoFolderCounts(DEMO_THREADS, [], 'all'),
      calendarEvents: DEMO_CALENDAR_EVENTS
    })
  },

  exitDemoMode: () => {
    set({
      isDemoMode: false,
      activeFolder: 'inbox',
      focusAccountId: 'all',
      unreadOnly: false,
      selectedThreadIds: [],
      drafts: [],
      unreadCountsByAccount: {},
      folderCounts: { ...EMPTY_FOLDER_COUNTS },
      accounts: [],
      threads: [],
      failedQueueItems: [],
      customFolders: [],
      activeCustomFolder: null,
      customFolderThreads: [],
      isLoadingCustomFolder: false,
      calendarEvents: []
    })
  },

  reloadAccountStatusFromDb: () => {
    if (get().isDemoMode) return
    try {
      const storedAccounts = listAccounts()
      const failedQueueItems = safeListFailedQueue()
      const customFolders = safeListCustomFolders()
      const activeCustom = get().activeCustomFolder
      const nextActiveCustom = activeCustom
        ? customFolders.find(
            (f) => f.accountId === activeCustom.accountId && f.remoteId === activeCustom.remoteId
          ) ?? activeCustom
        : null
      set({
        accounts: storedAccounts,
        failedQueueItems,
        customFolders,
        activeCustomFolder: nextActiveCustom
      })
    } catch {
      // Ignore DB reload errors
    }
  },

  reloadThreadsFromDb: () => {
    try {
      const storedAccounts = listAccounts()
      const storedDrafts = listDrafts()
      const failedQueueItems = safeListFailedQueue()
      const customFolders = safeListCustomFolders()
      if (storedAccounts.length > 0) {
        const storedThreads = loadThreadsForUi(storedAccounts)
        const currentFocus = get().focusAccountId
        const nextFocus =
          currentFocus === 'all' || storedAccounts.some((a) => a.id === currentFocus)
            ? currentFocus
            : 'all'
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(nextFocus === 'all' ? null : nextFocus)
        const activeCustom = get().activeCustomFolder
        const customFolderThreads =
          activeCustom && typeof loadThreadsForCustomFolder === 'function'
            ? loadThreadsForCustomFolder(activeCustom.accountId, activeCustom.remoteId, storedAccounts)
            : get().customFolderThreads
        set({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          failedQueueItems,
          customFolders,
          customFolderThreads,
          unreadCountsByAccount,
          folderCounts,
          drafts: storedDrafts,
          focusAccountId: nextFocus
        })
      } else {
        set({
          failedQueueItems,
          customFolders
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
      const failedQueueItems = safeListFailedQueue()
      const customFolders = safeListCustomFolders()
      if (storedAccounts.length > 0) {
        const storedThreads = loadThreadsForUi(storedAccounts)
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        const currentFocus = get().focusAccountId
        const nextFocus =
          currentFocus === 'all' || storedAccounts.some((a) => a.id === currentFocus)
            ? currentFocus
            : 'all'
        const unreadCountsByAccount = loadUnreadCountsByAccount()
        const folderCounts = loadFolderCounts(nextFocus === 'all' ? null : nextFocus)
        const activeCustom = get().activeCustomFolder
        const nextActiveCustom = activeCustom
          ? customFolders.find(
              (f) => f.accountId === activeCustom.accountId && f.remoteId === activeCustom.remoteId
            ) ?? null
          : null
        const customFolderThreads =
          nextActiveCustom && typeof loadThreadsForCustomFolder === 'function'
            ? loadThreadsForCustomFolder(nextActiveCustom.accountId, nextActiveCustom.remoteId, storedAccounts)
            : []
        syncWorkManagerSchedule(get().backgroundSyncEnabled, storedAccounts)
        set({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          failedQueueItems,
          customFolders,
          activeCustomFolder: nextActiveCustom,
          customFolderThreads,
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
          failedQueueItems,
          customFolders: [],
          activeCustomFolder: null,
          customFolderThreads: [],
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

  createCalendarEvent: async (opts) => {
    const storedAccounts = listAccounts()
    const targetAcc = opts.accountId
      ? storedAccounts.find((a) => a.id === opts.accountId)
      : storedAccounts[0]
    await createRemoteOrLocalEvent({
      account: targetAcc,
      title: opts.title,
      startAt: opts.startAt,
      endAt: opts.endAt,
      allDay: opts.allDay,
      location: opts.location,
      description: opts.description
    })
    get().reloadFromDb()
    get().showToast(`Added "${opts.title}"`, undefined, 2200)
  },

  deleteCalendarEvent: async (eventId) => {
    if (get().isDemoMode) {
      set((state) => ({
        calendarEvents: state.calendarEvents.filter((e) => e.id !== eventId)
      }))
      get().showToast('Event deleted', undefined, 2000)
      return
    }
    const existing = get().calendarEvents.find((e) => e.id === eventId)
    if (!existing) {
      deleteCalendarEventById(eventId)
      get().reloadFromDb()
      get().showToast('Event deleted', undefined, 2000)
      return
    }
    const storedAccounts = listAccounts()
    const account = storedAccounts.find((a) => a.id === existing.accountId)
    set((state) => ({
      calendarEvents: state.calendarEvents.filter((e) => e.id !== eventId)
    }))
    try {
      await deleteRemoteOrLocalEvent(account, existing)
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      get().showToast('Event deleted', undefined, 2000)
    } catch (err) {
      set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not delete event: ${msg}`, undefined, 3800)
    }
  },

  addIcsFeed: async (name, url, color = '#3B82F6') => {
    const trimmedUrl = url.trim().replace(/^webcal:/i, 'https:')
    if (!isPublicHttpsUrl(trimmedUrl)) {
      throw new Error('Enter an https:// or webcal:// .ics calendar URL on a public server.')
    }
    const id = `feed-${Date.now()}`
    upsertCalendarFeed({
      id,
      name: name.trim() || 'Subscribed Calendar',
      url: trimmedUrl,
      color
    })
    await syncAllCalendars()
    get().reloadFromDb()
    get().showToast(`Subscribed to ${name.trim() || 'calendar feed'}`, undefined, 2400)
  },

  removeIcsFeed: (feedId) => {
    deleteCalendarFeedById(feedId)
    get().reloadFromDb()
    get().showToast('Calendar feed removed', undefined, 2000)
  },

  setActiveFolder: (activeFolder) => {
    set({ activeFolder, activeCustomFolder: null, selectedThreadIds: [] })
    try {
      if (!get().isDemoMode) savePreference('activeFolder', activeFolder)
    } catch {
      // Ignore persistence error
    }
    refreshCounts()
  },

  openCustomFolder: async (folder) => {
    const accounts = get().accounts
    let cached: MobileThreadItem[] = []
    if (!get().isDemoMode && typeof loadThreadsForCustomFolder === 'function') {
      try {
        cached = loadThreadsForCustomFolder(folder.accountId, folder.remoteId, accounts)
      } catch {
        cached = []
      }
    }
    set({
      activeCustomFolder: folder,
      customFolderThreads: cached,
      selectedThreadIds: [],
      isLoadingCustomFolder: !get().isDemoMode
    })

    if (get().isDemoMode) return
    try {
      await fetchCustomFolderMessages(folder.accountId, folder)
      const latestAccounts = listAccounts()
      const updatedThreads = loadThreadsForCustomFolder(
        folder.accountId,
        folder.remoteId,
        latestAccounts
      )
      const updatedFolders = safeListCustomFolders()
      const stillOpen =
        get().activeCustomFolder?.accountId === folder.accountId &&
        get().activeCustomFolder?.remoteId === folder.remoteId
      set({
        customFolders: updatedFolders,
        ...(stillOpen ? { customFolderThreads: updatedThreads } : {}),
        isLoadingCustomFolder: false
      })
    } catch (err) {
      set({ isLoadingCustomFolder: false })
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Could not load ${folder.name}: ${msg}`, undefined, 3600)
    }
  },

  refreshActiveCustomFolder: async () => {
    const folder = get().activeCustomFolder
    if (!folder) return
    await get().openCustomFolder(folder)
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
    const username = (input.username || email).trim()
    const testRes = await testImapConnection({
      email,
      username,
      password: input.password,
      imapHost: input.imapHost.trim(),
      imapPort: input.imapPort,
      imapSecure: input.imapSecure,
      smtpHost: input.smtpHost.trim(),
      smtpPort: input.smtpPort,
      smtpSecure: input.smtpSecure
    })

    const accountId = `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    await setSecret(secretKeyForAccount(accountId), input.password)

    const newAccount: StoredAccount = {
      id: accountId,
      provider: 'imap',
      name: input.name.trim() || email.split('@')[0],
      email,
      username,
      color: input.color,
      icon: input.icon,
      signatureHtml: '',
      isEnabled: true,
      imapHost: input.imapHost.trim(),
      imapPort: input.imapPort,
      imapSecure: input.imapSecure,
      smtpHost: input.smtpHost.trim(),
      smtpPort: input.smtpPort,
      smtpSecure: input.smtpSecure,
      specialFoldersJson: JSON.stringify(testRes.specialFolders || { inbox: 'INBOX' }),
      calendarEnabled: true,
      syncStatus: 'syncing'
    }

    upsertAccount(newAccount)
    get().reloadFromDb()

    set({ isSyncing: true })
    try {
      await syncSingleAccount(newAccount)
      get().reloadFromDb()
      get().showToast(`Connected ${newAccount.name}`, undefined, 2600)
    } finally {
      set({ isSyncing: false })
    }
  },

  connectOAuthAccount: async (input) => {
    const tokens =
      input.provider === 'gmail'
        ? await signInWithGooglePkce(input.clientId)
        : await signInWithMicrosoftPkce(input.clientId)

    const email = tokens.email || `${input.provider}@user`
    const accountId = `acc-${input.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    await saveOAuthTokens(accountId, tokens)

    const newAccount: StoredAccount = {
      id: accountId,
      provider: input.provider,
      name: input.name?.trim() || tokens.displayName || email.split('@')[0],
      email,
      color: input.color,
      icon: input.icon,
      signatureHtml: '',
      isEnabled: true,
      oauthClientId: input.clientId.trim(),
      calendarEnabled: true,
      syncStatus: 'syncing'
    }

    upsertAccount(newAccount)
    get().reloadFromDb()

    set({ isSyncing: true })
    try {
      await syncSingleAccount(newAccount)
      get().reloadFromDb()
      get().showToast(`Connected ${newAccount.name}`, undefined, 2600)
    } finally {
      set({ isSyncing: false })
    }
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
    get().reloadFromDb()
    get().showToast('Account removed', undefined, 2200)
  },

  markThreadRead: (threadId, isRead) => {
    const prev = findThreadById(threadId)
    if (!prev) return
    set((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, isRead } : t)),
      customFolderThreads: state.customFolderThreads.map((t) =>
        t.id === threadId ? { ...t, isRead } : t
      )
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
    const prev = findThreadById(threadId)
    if (!prev) return
    const nextStarred = !prev.isStarred
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, isStarred: nextStarred } : t
      ),
      customFolderThreads: state.customFolderThreads.map((t) =>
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
    const prev = findThreadById(threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'archive' } : t
      ),
      customFolderThreads: state.customFolderThreads.map((t) =>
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
          ),
          customFolderThreads: state.customFolderThreads.map((t) =>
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
    const prev = findThreadById(threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'inbox' } : t
      ),
      customFolderThreads: state.customFolderThreads.map((t) =>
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
          ),
          customFolderThreads: state.customFolderThreads.map((t) =>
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
    const prev = findThreadById(threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, folderRole: 'trash' } : t)),
      customFolderThreads: state.customFolderThreads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'trash' } : t
      ),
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
          ),
          customFolderThreads: state.customFolderThreads.map((t) =>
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

  moveThreadToFolder: (threadId, target) => {
    const prev = findThreadById(threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    const prevCustomFolderId = prev.customFolderId ?? null
    const nextCustomFolderId = target.customFolderId ?? null

    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId
          ? { ...t, folderRole: target.folderRole, customFolderId: nextCustomFolderId }
          : t
      ),
      customFolderThreads: state.activeCustomFolder
        ? state.customFolderThreads.filter((t) =>
            t.id !== threadId ||
            (nextCustomFolderId !== null &&
              state.activeCustomFolder?.remoteId === nextCustomFolderId)
          )
        : state.customFolderThreads,
      selectedThreadIds: state.selectedThreadIds.filter((id) => id !== threadId)
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMove({
        accountId: prev.accountId,
        threadId,
        targetFolderRole: target.folderRole,
        targetCustomFolderId: nextCustomFolderId,
        targetFolderName: target.folderName,
        previousCustomFolderId: prevCustomFolderId
      })
    }
    refreshCounts()

    get().showToast(
      `Moved to ${target.folderName}`,
      () => {
        if (queueId) {
          cancelBackgroundFlush(`mut:${queueId}`)
          cancelQueuedMutation(queueId, threadId, {
            folderRole: prevRole,
            customFolderId: prevCustomFolderId
          })
        }
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === threadId
              ? { ...t, folderRole: prevRole, customFolderId: prevCustomFolderId }
              : t
          ),
          customFolderThreads:
            state.activeCustomFolder &&
            prevCustomFolderId === state.activeCustomFolder.remoteId &&
            !state.customFolderThreads.some((t) => t.id === threadId)
              ? [prev, ...state.customFolderThreads]
              : state.customFolderThreads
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
    const prev = findThreadById(threadId)
    if (!prev) return
    // Security boundary: permanent deletion is only allowed from Trash
    if (prev.folderRole !== 'trash') return

    set((state) => ({
      threads: state.threads.filter((t) => t.id !== threadId),
      customFolderThreads: state.customFolderThreads.filter((t) => t.id !== threadId),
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

  retryFailedAction: async (queueId) => {
    if (get().isDemoMode) return
    const item = retryFailedQueueItem(queueId)
    set({ failedQueueItems: safeListFailedQueue() })
    if (!item) return
    try {
      const res = await flushAccountQueue(item.accountId)
      get().reloadThreadsFromDb()
      if (res.errors.length > 0) {
        get().showToast(`Retry failed: ${res.errors[0]}`, undefined, 4000)
      } else {
        get().showToast('Action retried successfully', undefined, 2400)
      }
    } catch (err) {
      get().reloadAccountStatusFromDb()
      const msg = err instanceof Error ? err.message : String(err)
      get().showToast(`Retry failed: ${msg}`, undefined, 4000)
    }
  },

  discardFailedAction: (queueId) => {
    if (get().isDemoMode) return
    discardFailedQueueItem(queueId)
    set({ failedQueueItems: safeListFailedQueue() })
    get().showToast('Failed action discarded', undefined, 2200)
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

  deleteLocalDraft: (draftId) => {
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

  sendReplyWithUndo: (threadId, recipientName, body, opts) => {
    const prev = findThreadById(threadId)
    const trimmed = body.trim()
    if (!prev || !trimmed) return
    const snapshot = { ...prev, messages: [...prev.messages] }
    const newMsgId = `m-sent-${Date.now()}`
    const senderAcc = get().accounts.find((a) => a.id === prev.accountId)
    const fromName = senderAcc?.name || 'You'
    const recipientEmail =
      [...prev.messages].reverse().find((m) => !m.isSelf)?.fromEmail ||
      (!get().isDemoMode ? getLatestExternalSenderEmail(prev.id) : null) ||
      prev.latestFrom.email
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
                    toLabel: `to ${recipientName}`,
                    timeLabel: 'Just now',
                    dateLabel: 'Today',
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
        get().deleteLocalDraft(opts.draftId)
      }
      if (get().isDemoMode) return
      enqueueSendEmail({
        accountId: prev.accountId,
        // The sender of the newest message on screen, not whoever the thread summary names
        to: [recipientEmail],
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

    get().showToast(
      isScheduled ? `Scheduled reply to ${recipientName}` : `Sending reply to ${recipientName}…`,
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
    draftId
  }) => {
    const label = scheduledLabel
      ? `Scheduled for ${scheduledLabel}`
      : `Sending to ${to || 'recipient'}…`

    const sendKey = `send-compose-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const recipients = to
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.includes('@'))
    const isScheduled = typeof sendAfter === 'number' && sendAfter > Date.now()

    scheduleBackgroundFlush(sendKey, 4500, () => {
      if (draftId) {
        get().deleteLocalDraft(draftId)
      }
      if (get().isDemoMode || recipients.length === 0) return
      enqueueSendEmail({
        accountId,
        to: recipients,
        cc: parseRecipientList(cc),
        bcc: parseRecipientList(bcc),
        subject: subject || '(No subject)',
        bodyText: body,
        inReplyTo,
        references,
        threadId: gmailThreadId ? `${accountId}::${gmailThreadId}` : undefined,
        sendAfter
      })
      if (!isScheduled) {
        flushQueueWithErrorToast(accountId)
      }
    })

    get().showToast(
      label,
      () => {
        cancelBackgroundFlush(sendKey)
      },
      4500
    )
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
      const now = Date.now()
      const shouldSyncCal = now - lastCalendarSyncAt >= CALENDAR_SYNC_COOLDOWN_MS
      const calPromise = shouldSyncCal
        ? syncAllCalendars()
            .then((n) => {
              lastCalendarSyncAt = Date.now()
              if (n > 0 && !get().isDemoMode) {
                set({ calendarEvents: loadCalendarEventsForUi(listAccounts()) })
              }
            })
            .catch(() => {})
        : Promise.resolve()

      const res = await syncAllAccounts({ forceFull: true })
      get().reloadThreadsFromDb()
      if (res.errors.length > 0) {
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
  }
}})
