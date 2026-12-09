import { PermissionsAndroid } from 'react-native'
import { create } from 'zustand'
import type {
  Account,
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
  deleteDraftById,
  enqueueSendEmail,
  enqueueThreadMutation,
  getKvSetting,
  getLatestExternalSenderEmail,
  listAccounts,
  listCalendarFeeds,
  listDrafts,
  loadCalendarEventsForUi,
  loadSavedPreferences,
  loadThreadsForUi,
  openMobileDb,
  setKvSetting,
  updateAccountAppearance as dbUpdateAccountAppearance,
  upsertAccount,
  upsertCalendarFeed,
  upsertDraft,
  type StoredAccount,
  type StoredCalendarFeed
} from '../db/mobileDatabase'
import { validateRecipients, type LocalDraft } from '../compose/composerUtils'
import { createRemoteOrLocalEvent, isPublicHttpsUrl, syncAllCalendars } from '../sync/calendarSync'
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

interface MobileAppState {
  initialized: boolean
  isDemoMode: boolean
  themeId: ThemeId
  rowStyle: AccountRowStyle
  backgroundSyncEnabled: boolean
  instantNotificationsEnabled: boolean
  smartIntentBarEnabled: boolean
  aiConfig: MobileAiConfig
  focusAccountId: string | 'all'
  category: InboxCategory
  accounts: Account[]
  threads: MobileThreadItem[]
  drafts: LocalDraft[]
  calendarEvents: MobileCalendarItem[]
  calendarFeeds: StoredCalendarFeed[]
  isSyncing: boolean
  toast: UndoToastState | null

  initApp: () => Promise<void>
  reloadFromDb: () => void
  reloadThreadsFromDb: () => void
  enterDemoMode: () => void
  exitDemoMode: () => void
  setThemeId: (id: ThemeId) => void
  setRowStyle: (style: AccountRowStyle) => void
  setBackgroundSyncEnabled: (enabled: boolean) => void
  setInstantNotificationsEnabled: (enabled: boolean) => void
  setSmartIntentBarEnabled: (enabled: boolean) => void
  setAiConfig: (patch: Partial<MobileAiConfig>) => void
  selectFocusAccount: (id: string | 'all') => void
  setCategory: (category: InboxCategory) => void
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
  deleteCalendarEvent: (eventId: string) => void
  addIcsFeed: (name: string, url: string, color?: string) => Promise<void>
  removeIcsFeed: (feedId: string) => void
  markThreadRead: (threadId: string, isRead: boolean) => void
  toggleStarThread: (threadId: string) => void
  archiveThread: (threadId: string) => void
  trashThread: (threadId: string) => void
  saveDraft: (draft: LocalDraft) => void
  deleteDraft: (draftId: string) => void
  sendReplyWithUndo: (threadId: string, recipientName: string, body: string) => void
  sendComposedEmailWithUndo: (opts: {
    draftId?: string
    draftSnapshot?: LocalDraft
    accountId: string
    to: string[]
    cc?: string[]
    bcc?: string[]
    subject: string
    body: string
    inReplyTo?: string
    threadId?: string
  }) => { ok: boolean; error?: string }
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
    if (synced > 0 && state.initialized && !state.isDemoMode) {
      state.reloadThreadsFromDb()
    }
  } finally {
    if (opts.checkId) mailCheckFinished(opts.checkId)
  }
}

export const useMobileStore = create<MobileAppState>((set, get) => ({
  initialized: false,
  isDemoMode: false,
  themeId: 'dark',
  rowStyle: 'gradient',
  backgroundSyncEnabled: true,
  instantNotificationsEnabled: false,
  smartIntentBarEnabled: true,
  aiConfig: DEFAULT_AI_CONFIG,
  focusAccountId: 'all',
  category: 'all',
  accounts: [],
  threads: [],
  drafts: [],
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
        const storedThreads = loadThreadsForUi(storedAccounts)
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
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
          accounts: storedAccounts,
          threads: storedThreads,
          drafts: storedDrafts,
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
          smartIntentBarEnabled: smartEnabled,
          aiConfig,
          accounts: [],
          threads: [],
          drafts: [],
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
      focusAccountId: 'all',
      accounts: DEMO_ACCOUNTS,
      threads: DEMO_THREADS,
      drafts: [],
      calendarEvents: DEMO_CALENDAR_EVENTS
    })
  },

  exitDemoMode: () => {
    set({
      isDemoMode: false,
      focusAccountId: 'all',
      accounts: [],
      threads: [],
      drafts: [],
      calendarEvents: []
    })
  },

  reloadThreadsFromDb: () => {
    try {
      const storedAccounts = listAccounts()
      if (storedAccounts.length > 0) {
        const storedThreads = loadThreadsForUi(storedAccounts)
        set((state) => ({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          focusAccountId:
            state.focusAccountId === 'all' ||
            storedAccounts.some((a) => a.id === state.focusAccountId)
              ? state.focusAccountId
              : 'all'
        }))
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
        const storedThreads = loadThreadsForUi(storedAccounts)
        const storedEvents = loadCalendarEventsForUi(storedAccounts)
        syncWorkManagerSchedule(get().backgroundSyncEnabled, storedAccounts)
        set((state) => ({
          isDemoMode: false,
          accounts: storedAccounts,
          threads: storedThreads,
          drafts: storedDrafts,
          calendarEvents: storedEvents,
          calendarFeeds: feeds,
          focusAccountId:
            state.focusAccountId === 'all' ||
            storedAccounts.some((a) => a.id === state.focusAccountId)
              ? state.focusAccountId
              : 'all'
        }))
      } else {
        syncWorkManagerSchedule(false, [])
        set({
          isDemoMode: false,
          focusAccountId: 'all',
          accounts: [],
          threads: [],
          drafts: [],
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

  deleteCalendarEvent: (eventId) => {
    deleteCalendarEventById(eventId)
    get().reloadFromDb()
    get().showToast('Event deleted', undefined, 2000)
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

  selectFocusAccount: (id) =>
    set((state) => ({
      focusAccountId: state.focusAccountId === id && id !== 'all' ? 'all' : id
    })),

  setCategory: (category) => set({ category }),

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
        void flushAccountQueue(prev.accountId)
      })
    }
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
        void flushAccountQueue(prev.accountId)
      })
    }
  },

  archiveThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, folderRole: 'archive' } : t
      )
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'archive'
      })
    }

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
      },
      UNDO_TRIAGE_MS
    )

    if (queueId) {
      const flushKey = `mut:${queueId}`
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        void flushAccountQueue(prev.accountId)
      })
    }
  },

  trashThread: (threadId) => {
    const prev = get().threads.find((t) => t.id === threadId)
    if (!prev) return
    const prevRole = prev.folderRole
    set((state) => ({
      threads: state.threads.map((t) => (t.id === threadId ? { ...t, folderRole: 'trash' } : t))
    }))

    let queueId: string | null = null
    if (!get().isDemoMode) {
      queueId = enqueueThreadMutation({
        accountId: prev.accountId,
        threadId,
        action: 'trash'
      })
    }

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
      },
      UNDO_TRIAGE_MS
    )

    if (queueId) {
      const flushKey = `mut:${queueId}`
      activeUndoFlushKey = flushKey
      scheduleBackgroundFlush(flushKey, UNDO_TRIAGE_MS + 100, () => {
        void flushAccountQueue(prev.accountId)
      })
    }
  },

  sendReplyWithUndo: (threadId, recipientName, body) => {
    const prev = get().threads.find((t) => t.id === threadId)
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

    const sendKey = `send-reply-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    if (!get().isDemoMode) {
      // Independent per-send timer so rapid-fire sends never cancel each other
      scheduleBackgroundFlush(sendKey, 4500, () => {
        enqueueSendEmail({
          accountId: prev.accountId,
          // The sender of the newest message on screen, not whoever the thread summary names
          to: [recipientEmail],
          subject: prev.subject.toLowerCase().startsWith('re:')
            ? prev.subject
            : `Re: ${prev.subject}`,
          bodyText: trimmed,
          threadId: prev.id
        })
        void flushAccountQueue(prev.accountId)
      })
    }

    get().showToast(
      `Sending reply to ${recipientName}…`,
      () => {
        cancelBackgroundFlush(sendKey)
        set((state) => ({
          threads: state.threads.map((t) => (t.id === threadId ? snapshot : t))
        }))
      },
      4500
    )
  },

  saveDraft: (draft) => {
    if (!get().isDemoMode) {
      upsertDraft(draft)
    }
    set((state) => ({
      drafts: [draft, ...state.drafts.filter((d) => d.id !== draft.id)].sort(
        (a, b) => b.updatedAt - a.updatedAt
      )
    }))
  },

  deleteDraft: (draftId) => {
    if (!get().isDemoMode) {
      deleteDraftById(draftId)
    }
    set((state) => ({
      drafts: state.drafts.filter((d) => d.id !== draftId)
    }))
  },

  sendComposedEmailWithUndo: ({
    draftId,
    draftSnapshot,
    accountId,
    to,
    cc = [],
    bcc = [],
    subject,
    body,
    inReplyTo,
    threadId
  }) => {
    const validation = validateRecipients({ to, cc, bcc })
    if (!validation.valid) {
      return { ok: false, error: validation.errorMessage || 'Invalid recipient address.' }
    }

    const totalRecipients = validation.to.length + validation.cc.length + validation.bcc.length
    const recipientSummary =
      totalRecipients === 1
        ? validation.to[0]
        : `${validation.to[0]} +${totalRecipients - 1}`
    const label = `Sending to ${recipientSummary}…`

    const existingDraft = draftId ? get().drafts.find((d) => d.id === draftId) : undefined
    const recoverableDraft: LocalDraft | undefined = draftSnapshot ?? existingDraft

    // Hide the draft optimistically during the 4.5s fuse; SQLite deletion happens only once the fuse expires
    if (draftId) {
      set((state) => ({
        drafts: state.drafts.filter((d) => d.id !== draftId)
      }))
    }

    const sendKey = `send-compose-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    scheduleBackgroundFlush(sendKey, 4500, () => {
      if (!get().isDemoMode) {
        enqueueSendEmail({
          accountId,
          to: validation.to,
          cc: validation.cc.length > 0 ? validation.cc : undefined,
          bcc: validation.bcc.length > 0 ? validation.bcc : undefined,
          subject: subject.trim() || '(No subject)',
          bodyText: body,
          inReplyTo: inReplyTo || undefined,
          references: inReplyTo || undefined,
          threadId: threadId || undefined
        })
        if (draftId) {
          deleteDraftById(draftId)
        }
        void flushAccountQueue(accountId)
      }
    })

    get().showToast(
      label,
      () => {
        cancelBackgroundFlush(sendKey)
        if (recoverableDraft) {
          const restored: LocalDraft = { ...recoverableDraft, updatedAt: Date.now() }
          get().saveDraft(restored)
        }
      },
      4500
    )

    return { ok: true }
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
}))
