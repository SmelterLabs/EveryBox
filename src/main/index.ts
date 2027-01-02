import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, Notification, powerMonitor, session, shell } from 'electron'
import { basename, dirname, extname, join } from 'path'
import { constants, rmSync } from 'fs'
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { extensionFromMimeType } from '../shared/attachmentUtils'
import { GlassmailDB } from './db/database'
import { cleanDateFormat, cleanFirstDay, cleanWorkingHours, configureRegion } from '../shared/region'
import { messagesFileNeedsUpdate } from './db/messages-layout'
import { runMessagesUpdateInWorker } from './db/messages-layout-runner'
import { seedDemoDataIfEmpty } from './db/seed'
import { GOOGLE_OAUTH_SECRET_KEY, SecretStore } from './security/secrets'
import { isAppRendererFile, isAppRendererUrl } from './security/navigation'
import {
  FileIconLruCache,
  buildAutopilotRuleDeletePrompt,
  buildCrossAccountMovePrompt,
  buildVoiceProfileDeletePrompt,
  newCloudAiProviders,
  newCredentialDestinations,
  cleanAiSettings,
  newRemoteAiHosts,
  normalizeSafeFileIconExtension,
  parseForwardOf,
  parseSendEmailPayload,
  widenedMcpVisibility
} from './security/ipc-input'
import {
  connectionFailureMessage,
  extractGoogleRefreshToken,
  isGmailHost,
  localAiDetectUrl,
  parseAutopilotRule
} from './security/guards'
import { askAboutSavedOllamaCloudModel, confirmLocalAi, shareNewAccountWithAgents } from './security/consent'
import {
  buildCancelledInviteRemovePrompt,
  buildRemoteCalendarBatchDeletePrompt,
  buildRemoteCalendarDeletePrompt
} from './security/calendar-confirm'
import {
  ATTACHMENT_CACHE_DIR,
  OPENS_DIRECTLY,
  attachmentCacheKey,
  attachmentCachePath,
  sanitizeAttachmentFilename
} from './security/attachments'
import { getAuthorizedGoogleClient, runGoogleOAuthLoopback } from './mail/gmail-oauth'
import { editConnectedAccount, runOutgoingAndCalendarChecks } from './mail/account-edit'
import { discoverMailAccount } from './mail/mail-discovery'
import { inviteDateOf, mailPasswordCalendarHost, normalizeCalDavUrl, normalizeIcsFeedUrl } from './calendar/caldav-sync'
import { planPermanentDelete } from './mail/threading'
import { fetchGmailAttachment, upsertGmailDraft } from './mail/gmail-sync'
import { resolveInlineCidImagesForThread } from './mail/inline-cid'
import { ForwardedFiles } from './mail/forwarded-files'
import { fetchImapAttachment, makeImapMessageId, testImapConnection, upsertImapDraft } from './mail/imap-sync'
import {
  describeOutlookComError,
  listOutlookStores,
  saveOutlookComAttachment,
  sendOrSaveOutlookComMessage
} from './mail/outlook-com-sync'
import { createGraphClient, microsoftClientId, microsoftSecretKey, runMicrosoftSignIn } from './mail/microsoft-graph'
import { fetchMicrosoftAttachment, saveMicrosoftDraft } from './mail/microsoft-sync'
import { isLocalOnlyDraft, isOpenDraft, latestMessageIndex } from '../../packages/shared/src/message-folder'
import { parseSenderRules, type SenderRuleChange } from '../../packages/shared/src/sender-rules'
import { getSenderRules, markSpam, saveSenderRules, undoSpam, type MovedMessage } from './mail/spam'
import { SyncManager, moveSnapshot, type ThreadMutationSnapshot } from './mail/sync-manager'
import { harvestContacts } from './mail/contact-harvester'
import { CalendarManager, shouldBroadcastCalendarSync } from './calendar/calendar-manager'
import {
  detectLocalAI,
  isAIUnconfigured,
  isAgentCliProvider,
  ollamaCloudModelInUse,
  selectFirstRunningLocalAI,
  setBackgroundCloudCallStore,
  setInteractiveCloudCallStore,
  setOllamaCloudRefusedHandler
} from './ai/provider'
import { builtInGoogleClient, resolveGoogleClient } from './oauth/googleClient'
import { parseGoogleOAuthClientJson } from './oauth/googleJson'
import { DECISION_SECRET_KEYS, readDecisionApiKeys, testDecisionProvider } from './ai/decisions'
import { TriageWorker } from './ai/triage-worker'
import { askInboxAssistant } from './ai/assistant'
import { createAIStreamCoalescer } from './ai/stream-coalescer'
import { summarizeThread } from './ai/summarizer'
import { draftVoiceMatchedReply, learnVoiceProfile, previewVoiceSample } from './ai/writer'
import {
  checkDueReminders,
  clearProcessedRuleCache,
  compileNaturalLanguageRule,
  getWaitingOnYouItems,
  previewAutopilotRule,
  resetPreDraftRetryState,
  runAutopilotPass,
  undoAutopilotLog,
  updateAutopilotRule
} from './ai/autopilot'
import { acceptHabitSuggestion, dismissHabitSuggestion, recordHabitForThreadMetadata } from './ai/habits'
import { parseNaturalLanguageSearch } from './ai/nl-search'
import { applyAppUpdate, checkForAppUpdates, readCheckoutHeadSha, resolveRunningBuildIdentity } from './updater'
import {
  appendQueryParamsToUrl,
  buildRendererQueryParams,
  getTitleBarOverlayOptions,
  getWindowBackgroundColor
} from './windowChrome'
import { CompanionBridge } from './companion/bridge'
import {
  DataUpdateBroadcaster,
  resolveMutationBroadcastOptions,
  shouldBroadcastSyncFolder
} from './data-update-broadcaster'
import { ThreadContentRevisionTracker, buildThreadStateFingerprint } from './thread-state'
import {
  ATTACHMENT_CACHE_PRUNE_INTERVAL_MS,
  pruneAttachmentCache,
  sweepOrphanedTempDirs
} from './temp-cleanup'
import { WindowRefreshTracker } from './window-refresh'
import { closeThreadWindowAfterDelete } from './popout-delete'
import { StallDiagnosticsLogger, trackOperation } from './diagnostics/stall-logger'
import type {
  Account,
  AppSettings,
  AppUpdateApplyOptions,
  AppUpdateCheckOptions,
  AppUpdateStatus,
  AppVersionInfo,
  AssistantHistoryTurn,
  AutopilotRule,
  CalendarRsvpResult,
  CalendarRsvpStatus,
  ForwardInvitePayload,
  ProposeNewTimePayload,
  ProposeNewTimeResult,
  ComposerAttachment,
  ComposerAutosave,
  CreateCalendarEventPayload,
  CreateReminderPayload,
  DataUpdateTopic,
  DecisionAISettings,
  Folder,
  FolderCreateInput,
  FolderDeleteInput,
  FolderMoveInput,
  FolderPrefsInput,
  FolderRenameInput,
  HabitActionType,
  ImplicitCalendarEvent,
  MailboxId,
  SendEmailPayload,
  SenderPreference,
  Snippet,
  ThreadDetail,
  ThreadPreDraft,
  UpdateCalendarEventPayload,
  UpdateChannel,
  UpdateProgressEvent,
  VoiceProfile,
  VoiceProfileKind,
  Workspace
} from '../shared/types'

let mainWindow: BrowserWindow | null = null
let stallLogger: StallDiagnosticsLogger | null = null
const mainWindowRefreshTracker = new WindowRefreshTracker()
const threadWindows = new Map<string, BrowserWindow>()
let db: GlassmailDB
let secrets: SecretStore
let syncManager: SyncManager
let calendarManager: CalendarManager
let triageWorker: TriageWorker
let companionBridge: CompanionBridge
let lastUpdateStatus: AppUpdateStatus | null = null

const UPDATE_CACHE_TTL_MS = 5 * 60_000
const UPDATE_STARTUP_DELAY_MS = 12_000
const UPDATE_CHECK_INTERVAL_MS = 45 * 60_000
const CHECKOUT_HEAD_POLL_MS = 60_000

function broadcastToRendererWindows(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
  for (const win of threadWindows.values()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
}

function resolveRequestedUpdateChannel(requested?: UpdateChannel): UpdateChannel {
  if (requested === 'main' || requested === 'stable') return requested
  return db?.getSettings().updateChannel === 'main' ? 'main' : 'stable'
}

function getUpdaterBaseOptions() {
  const appPath = app.getAppPath()
  return {
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    appPath,
    repoDir: app.isPackaged ? undefined : appPath,
    companionBridgeActive: Boolean(companionBridge?.getStatus().running)
  }
}

// The build this process is actually running, captured once at startup. A git checkout can be
// pulled or switched while EveryBox keeps running the old build; update checks and the version
// badge must compare against what is running, never against whatever the disk holds now.
let bootIdentityPromise: Promise<AppVersionInfo | null> | null = null
function captureBootIdentity(): Promise<AppVersionInfo | null> {
  bootIdentityPromise ??= resolveRunningBuildIdentity(getUpdaterBaseOptions()).catch(() => null)
  return bootIdentityPromise
}

async function getUpdaterOptions() {
  const bootIdentity = await captureBootIdentity()
  return { ...getUpdaterBaseOptions(), bootIdentity: bootIdentity ?? undefined }
}

async function runAppUpdateCheck(opts?: AppUpdateCheckOptions): Promise<AppUpdateStatus> {
  const channel = resolveRequestedUpdateChannel(opts?.channel)
  const base = await getUpdaterOptions()
  if (
    opts?.force === false &&
    lastUpdateStatus &&
    lastUpdateStatus.channel === channel &&
    !lastUpdateStatus.error &&
    Date.now() - lastUpdateStatus.checkedAt < UPDATE_CACHE_TTL_MS
  ) {
    return {
      ...lastUpdateStatus,
      companionBridgeActive: base.companionBridgeActive
    }
  }
  const status = await checkForAppUpdates({ ...base, channel })
  lastUpdateStatus = status
  broadcastToRendererWindows('app:update-status', status)
  return status
}

// Prevent transient network/socket errors (e.g. IMAP TLS ECONNRESET) from popping up
// Electron's blocking native modal dialog and freezing the main process.
process.on('uncaughtException', (err) => {
  console.error('[EveryBox main uncaughtException]', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[EveryBox main unhandledRejection]', reason)
})

const ACCOUNT_COLORS = ['#3B82F6', '#2DD4BF', '#A78BFA', '#34C77B', '#F5B841', '#EC5C8A']

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])
const ALLOWED_FOLDER_ROLES = new Set<Folder['role']>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk',
  'custom'
])
const ICON_PROBE_DIR = join(tmpdir(), 'everybox-icon-probe')

function wipeIconProbeDirSync(): void {
  try {
    rmSync(ICON_PROBE_DIR, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup on exit
  }
}
// Main-process allowlist of canonical local file paths explicitly chosen via OS file dialogs
const authorizedLocalAttachmentPaths = new Set<string>()

async function safeOpenExternal(rawUrl: unknown): Promise<{ ok: boolean; error?: string }> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
    return { ok: false, error: 'Invalid external URL.' }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, error: 'Malformed external URL.' }
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, error: `Blocked unsafe URL protocol: ${parsed.protocol}` }
  }
  await shell.openExternal(parsed.toString())
  return { ok: true }
}

const MARK_OF_THE_WEB = '[ZoneTransfer]\r\nZoneId=3\r\n'

// Marks a file as downloaded from the internet so Windows and Office treat it with care, and
// reports whether the mark is really there: some file systems (FAT, exFAT, some network shares)
// cannot hold it.
async function applyMarkOfTheWeb(filePath: string): Promise<boolean> {
  if (process.platform !== 'win32') return true
  const stream = `${filePath}:Zone.Identifier`
  return writeFile(stream, MARK_OF_THE_WEB, 'utf8')
    .then(() => readFile(stream, 'utf8'))
    .then(
      (written) => written === MARK_OF_THE_WEB,
      () => false
    )
}

function escapeDraftHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function isAuthorizedAttachmentPath(candidate: string): Promise<string | null> {
  if (!candidate || typeof candidate !== 'string') return null
  // A picked file is stored by its real path (in memory for the current session or persisted in SQLite
  // for saved drafts / autosaves / scheduled emails), so any other spelling of it is refused without
  // opening it (a page-supplied network path never reaches the file system).
  if (authorizedLocalAttachmentPaths.has(candidate) || db?.isDraftAttachmentPathAuthorized(candidate)) {
    return (await realpath(candidate).catch(() => null)) === candidate ? candidate : null
  }
  return attachmentCachePath(candidate)
}

const RENDERER_DIR = join(__dirname, '../renderer')

function isTrustedNavigationUrl(rawUrl: string): boolean {
  const devOrigin =
    !app.isPackaged && process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).origin
      : undefined
  return isAppRendererUrl(rawUrl, join(RENDERER_DIR, 'index.html'), devOrigin)
}

function getAppIconPath(): string {
  const base = app.getAppPath()
  return process.platform === 'win32' ? join(base, 'build/icon.ico') : join(base, 'build/icon.png')
}

function loadAppIcon() {
  const primary = nativeImage.createFromPath(getAppIconPath())
  if (!primary.isEmpty()) return primary
  const fallback = join(
    app.getAppPath(),
    process.platform === 'win32' ? 'build/icon.png' : 'build/icon.ico'
  )
  return nativeImage.createFromPath(fallback)
}

function createWindow(): void {
  const settings = db.getSettings()
  const iconPath = getAppIconPath()
  const appIcon = loadAppIcon()
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 960,
    minHeight: 540,
    show: false,
    icon: process.platform === 'win32' ? iconPath : appIcon,
    backgroundColor: getWindowBackgroundColor(settings),
    titleBarStyle: 'hidden',
    titleBarOverlay: getTitleBarOverlayOptions(settings),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: [`--everybox-region=${app.getSystemLocale()}`],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false
    }
  })

  if (!appIcon.isEmpty()) {
    mainWindow.setIcon(appIcon)
  }

  applyTitleBarOverlayToWindow(mainWindow, settings)

  // Defer showing until the renderer has painted the persisted theme (eliminating any
  // startup flash), with a fallback timer so launching from a hidden parent process on
  // Windows (STARTUPINFO.wShowWindow = SW_HIDE) never leaves EveryBox invisible.
  let shown = false
  const showMainWindow = (): void => {
    if (shown) return
    shown = true
    clearTimeout(fallbackShowTimer)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    }
  }
  const fallbackShowTimer = setTimeout(showMainWindow, 2500)
  mainWindow.once('ready-to-show', showMainWindow)

  const triggerCatchUpIfNeeded = (): void => {
    if (mainWindowRefreshTracker.consumeCatchUp(mainWindow)) {
      broadcastDataUpdated()
    }
  }

  mainWindow.on('focus', () => {
    mainWindow?.flashFrame(false)
    triggerCatchUpIfNeeded()
  })
  mainWindow.on('show', triggerCatchUpIfNeeded)
  mainWindow.on('restore', triggerCatchUpIfNeeded)
  stallLogger?.attachWindow(mainWindow, 'main')

  mainWindow.on('closed', () => {
    clearTimeout(fallbackShowTimer)
    mainWindow = null
    mainWindowRefreshTracker.reset()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void safeOpenExternal(url)
    return { action: 'deny' }
  })

  const query = buildRendererQueryParams(settings)
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(appendQueryParamsToUrl(process.env.ELECTRON_RENDERER_URL, query))
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'), { query })
  }
}

function openThreadWindow(threadId: string): void {
  const existing = threadWindows.get(threadId)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }

  const settings = db.getSettings()
  const thread = db.getThreadMetadata(threadId)
  const iconPath = getAppIconPath()
  const appIcon = loadAppIcon()

  // Gently cascade pop-out windows so opening multiple threads doesn't stack them invisibly
  const openCount = threadWindows.size
  let x: number | undefined
  let y: number | undefined
  if (mainWindow && !mainWindow.isDestroyed()) {
    const [mx, my] = mainWindow.getPosition()
    const [mw, mh] = mainWindow.getSize()
    const offset = (openCount % 6) * 28
    x = Math.round(mx + Math.max(40, (mw - 920) / 2) + offset)
    y = Math.round(my + Math.max(40, (mh - 760) / 2) + offset)
  }

  const win = new BrowserWindow({
    width: 920,
    height: 760,
    minWidth: 620,
    minHeight: 460,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    title: thread?.subject ? `${thread.subject} — EveryBox` : 'EveryBox',
    icon: process.platform === 'win32' ? iconPath : appIcon,
    backgroundColor: getWindowBackgroundColor(settings),
    titleBarStyle: 'hidden',
    titleBarOverlay: getTitleBarOverlayOptions(settings, 36),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: [`--everybox-region=${app.getSystemLocale()}`],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false
    }
  })

  if (!appIcon.isEmpty()) {
    win.setIcon(appIcon)
  }

  applyTitleBarOverlayToWindow(win, settings, 36)
  stallLogger?.attachWindow(win, 'thread-popout')
  threadWindows.set(threadId, win)

  win.on('closed', () => {
    threadWindows.delete(threadId)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    void safeOpenExternal(url)
    return { action: 'deny' }
  })

  const popoutQuery = buildRendererQueryParams(settings, { popoutThread: threadId })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(appendQueryParamsToUrl(process.env.ELECTRON_RENDERER_URL, popoutQuery))
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: popoutQuery
    })
  }
}

/** A small window shown while a one-time database update runs; null once the app has started. */
let startupNoticeWindow: BrowserWindow | null = null
let startupFinished = false

const STARTUP_NOTICE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{height:100%;margin:0}
body{background:#11151d;color:#e6ebf4;font:14px/1.5 "Segoe UI",system-ui,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:0 28px;box-sizing:border-box;-webkit-app-region:drag;user-select:none}
h1{font-size:16px;font-weight:600;margin:0 0 6px}
p{margin:0;color:#9aa7bc}
.bar{height:6px;border-radius:3px;background:#232a38;margin:16px 0 8px;overflow:hidden}
.fill{height:100%;width:0;background:#5b8def;border-radius:3px;transition:width .3s}
#pct{font-size:12px;color:#9aa7bc}
</style></head><body>
<h1>Updating your mail database</h1>
<p>This happens once and can take a few minutes. EveryBox opens by itself when it is done.</p>
<div class="bar"><div class="fill" id="fill"></div></div>
<div id="pct">Starting…</div>
</body></html>`

/**
 * Brings the stored mail up to the current table layout and indexes before the database is opened. The
 * work runs in a worker thread, so the notice window keeps answering however long it takes. A small mailbox
 * only needs a moment, so the window is shown when the work is still going after half a second.
 */
async function updateMailDatabaseLayout(userData: string): Promise<void> {
  const dbPath = join(userData, 'glassmail.sqlite') // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own data folder plus a fixed file name
  if (!messagesFileNeedsUpdate(dbPath)) return

  const notice = new BrowserWindow({
    width: 460,
    height: 190,
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    title: 'EveryBox',
    icon: process.platform === 'win32' ? getAppIconPath() : loadAppIcon(),
    backgroundColor: '#11151d',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  startupNoticeWindow = notice
  notice.on('closed', () => {
    if (startupNoticeWindow === notice) startupNoticeWindow = null
  })
  void notice.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(STARTUP_NOTICE_HTML)}`)

  const showTimer = setTimeout(() => {
    if (!notice.isDestroyed()) notice.show()
  }, 500)
  try {
    await runMessagesUpdateInWorker(join(__dirname, 'messages-layout-worker.js'), dbPath, (percent) => {
      if (notice.isDestroyed()) return
      notice.setProgressBar(percent / 100)
      const shown = Math.max(0, Math.min(100, Math.round(percent)))
      void notice.webContents
        .executeJavaScript(
          `document.getElementById('fill').style.width='${shown}%';document.getElementById('pct').textContent='${shown >= 90 && shown < 100 ? 'Finishing…' : `${shown}%`}';`
        )
        .catch(() => undefined)
    })
  } finally {
    clearTimeout(showTimer)
  }
}

const threadContentRevisions = new ThreadContentRevisionTracker()

const dataUpdateBroadcaster = new DataUpdateBroadcaster((_payload, meta) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const topics = meta.topicsForTarget(mainWindow.webContents)
    if (topics.length > 0) {
      mainWindow.webContents.send('glassmail:data-updated', { topics })
      mainWindowRefreshTracker.recordBroadcast(mainWindow)
    }
  }
  for (const win of threadWindows.values()) {
    if (!win.isDestroyed()) {
      const topics = meta.topicsForTarget(win.webContents)
      if (topics.length > 0) {
        win.webContents.send('glassmail:data-updated', { topics })
      }
    }
  }
}, 150)

function broadcastDataUpdated(
  topics?: DataUpdateTopic | readonly DataUpdateTopic[],
  opts?: { excludeSender?: unknown }
): void {
  companionBridge?.invalidateForTopics(topics)
  dataUpdateBroadcaster.schedule(topics, opts)
}

function getMainWindowMutationExcludeOpts(sender: unknown): { excludeSender?: unknown } | undefined {
  return resolveMutationBroadcastOptions(
    sender,
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  )
}

function recordHabitForThread(
  threadId: string,
  action: HabitActionType,
  opts?: { folderName?: string; threadMetadata?: ThreadDetail | null }
): void {
  try {
    const res = recordHabitForThreadMetadata(db, threadId, action, opts)
    if (res?.newSuggestion) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('habits:new-suggestion', res.newSuggestion)
      }
      broadcastDataUpdated(['habits'])
    }
  } catch (err) {
    console.warn('[EveryBox Habit] failed to record habit action:', err)
  }
}

function applyTitleBarOverlayToWindow(
  win: BrowserWindow,
  settings: AppSettings,
  heightOverride?: number
): void {
  if (win.isDestroyed()) return
  win.setTitleBarOverlay?.(getTitleBarOverlayOptions(settings, heightOverride))
}

function applyTitleBarOverlay(settings: AppSettings): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    applyTitleBarOverlayToWindow(mainWindow, settings)
  }
  for (const win of threadWindows.values()) {
    applyTitleBarOverlayToWindow(win, settings, 36)
  }
}

const ALLOWED_RENDERER_SECRET_KEY_RE =
  /^(?:ai_key:[a-z0-9_-]{1,40}|(?:imap|smtp|caldav)_pass:[a-z0-9_-]{1,64}|google_oauth_client_secret)$/i

// A yes/no question shown by the main process as a native dialog. The page cannot
// answer it, so it still protects the person if the page itself is ever compromised.
// Runs beside the connecting account, which agents do not see until the answer
function askToShareWithAgents(sender: Electron.WebContents, account: { id: string; email: string }): void {
  void shareNewAccountWithAgents(db, account, (opts) => confirmInMainProcess(sender, opts))
    .catch((err) => console.warn('[EveryBox agents]', err))
    .finally(() => broadcastDataUpdated(['settings']))
  broadcastDataUpdated(['settings'])
}

// Takes the words of deleted mail out of the search index, in small steps with pauses, while `mayGoOn`
let searchIndexTidyRunning = false
function tidySearchIndex(mayGoOn: () => boolean): void {
  if (searchIndexTidyRunning) return
  searchIndexTidyRunning = true
  const step = (): void => {
    try {
      searchIndexTidyRunning = mayGoOn() && db.tidySearchIndex()
    } catch (err) {
      searchIndexTidyRunning = false
      console.warn('[EveryBox search index]', err)
    }
    if (searchIndexTidyRunning) setTimeout(step, 50).unref?.()
  }
  step()
}

async function confirmInMainProcess(
  sender: Electron.WebContents | null,
  opts: { message: string; detail: string; confirmLabel: string; signal?: AbortSignal }
): Promise<boolean> {
  const dialogOpts: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', opts.confirmLabel],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: opts.message,
    detail: opts.detail,
    signal: opts.signal
  }
  const win = (sender && BrowserWindow.fromWebContents(sender)) || mainWindow
  const res = win ? await dialog.showMessageBox(win, dialogOpts) : await dialog.showMessageBox(dialogOpts)
  return res.response === 1
}

function registerIpc(): void {
  // Enforce senderFrame origin check across all IPC handlers registered below
  const rawHandle = ipcMain.handle.bind(ipcMain)
  const guardedHandle: typeof ipcMain.handle = (channel, listener) => {
    rawHandle(channel, (event, ...args) => {
      const senderUrl = event.senderFrame?.url || ''
      if (!isTrustedNavigationUrl(senderUrl)) {
        throw new Error(`Blocked IPC "${channel}" from untrusted frame.`)
      }
      return listener(event, ...args)
    })
  }
  ipcMain.handle = guardedHandle

  // ---- Settings ----
  ipcMain.handle('settings:get', () => {
    const s = db.getSettings()
    applyTitleBarOverlay(s)
    const { googleOAuthClientSecret: _scrubbed, ...safeSettings } = s
    return {
      ...safeSettings,
      hasGoogleOAuthClientSecret: secrets.has(GOOGLE_OAUTH_SECRET_KEY),
      hasBuiltInGoogleClient: Boolean(builtInGoogleClient())
    }
  })
  ipcMain.handle('settings:save', async (event, settings: AppSettings) => {
    if (typeof settings !== 'object' || settings === null) {
      throw new TypeError('Settings must be an object.')
    }
    const currentSettings = db.getSettings()
    cleanAiSettings(settings.ai, currentSettings.ai)
    // Email content is sent to the AI server named in settings. A new address that is not
    // on this computer needs a yes from the person, asked outside the page.
    const remoteAiHosts = newRemoteAiHosts(currentSettings.ai, settings.ai)
    if (
      remoteAiHosts.length > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message: `Send email content to ${remoteAiHosts.join(' and ')}?`,
        detail:
          'EveryBox sends the text of your emails to the AI server set in Settings. This address is not on this computer. Only continue if you entered it yourself.',
        confirmLabel: 'Use this server'
      }))
    ) {
      return { ok: false, error: 'AI server change was not confirmed.' }
    }
    const cloudAiProviders = newCloudAiProviders(currentSettings.ai, settings.ai)
    if (
      cloudAiProviders.length > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message: `Send email content to ${cloudAiProviders.join(' and ')}?`,
        detail:
          'EveryBox sends the text of your emails to the selected cloud AI provider for summaries, drafts, or background triage. Only continue if you chose this provider yourself.',
        confirmLabel: 'Use cloud AI'
      }))
    ) {
      return { ok: false, error: 'Cloud AI provider change was not confirmed.' }
    }
    const accountEmailsById = new Map(db.listAccounts().map((a) => [a.id, a.email]))
    const mcpWidenings = widenedMcpVisibility(currentSettings.mcp, settings.mcp, accountEmailsById)
    if (
      mcpWidenings.length > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message:
          !currentSettings.mcp.enabled && settings.mcp.enabled
            ? 'Allow local AI agents (MCP) to read your mail and calendar?'
            : 'Widen what local AI agents (MCP) can read?',
        detail: `This updates EveryBox's local MCP privacy rules (${mcpWidenings.join('; ')}). Local MCP tools on this computer will be able to read the newly exposed mail and calendar data. Only continue if you made this change yourself.`,
        confirmLabel: 'Allow access'
      }))
    ) {
      return { ok: false, error: 'MCP visibility change was not confirmed.' }
    }
    const incomingSecret = settings.googleOAuthClientSecret?.trim()
    if (incomingSecret) {
      const saved = secrets.trySet(GOOGLE_OAUTH_SECRET_KEY, incomingSecret)
      if (!saved.ok) return saved
    }
    const { googleOAuthClientSecret: _scrubbed, hasGoogleOAuthClientSecret: _flag, hasBuiltInGoogleClient: _builtIn, ...persistable } = settings
    // Never allow agent CLI providers as unattended background failover targets.
    if (persistable.ai?.backgroundProvider && isAgentCliProvider(persistable.ai.backgroundProvider)) {
      persistable.ai = { ...persistable.ai, backgroundProvider: undefined }
    }
    // Confirmed above, or already before: recorded here so the page cannot claim it
    persistable.ai = {
      ...persistable.ai,
      ollamaCloudApproved: ollamaCloudModelInUse(persistable.ai) ?? currentSettings.ai.ollamaCloudApproved
    }
    // Never faster than 5 seconds, whatever the page sends: this sets how often Google is called
    persistable.gmailCheckSeconds = Math.min(300, Math.max(5, Math.round(Number(settings.gmailCheckSeconds)) || 15))
    persistable.updateChannel = settings.updateChannel === 'main' ? 'main' : 'stable'
    persistable.dateFormat = cleanDateFormat(settings.dateFormat)
    persistable.firstDayOfWeek = cleanFirstDay(settings.firstDayOfWeek)
    persistable.workingHours = cleanWorkingHours(settings.workingHours)
    persistable.mcp = {
      enabled: Boolean(settings.mcp.enabled),
      hiddenAccountIds: Array.isArray(settings.mcp.hiddenAccountIds)
        ? settings.mcp.hiddenAccountIds.map((s) => String(s).trim()).filter(Boolean)
        : [],
      hiddenFolders: Array.isArray(settings.mcp.hiddenFolders)
        ? settings.mcp.hiddenFolders.map((s) => String(s).trim()).filter(Boolean)
        : [],
      hiddenSenders: Array.isArray(settings.mcp.hiddenSenders)
        ? settings.mcp.hiddenSenders.map((s) => String(s).trim()).filter(Boolean)
        : []
    }
    db.saveSettings(persistable)
    companionBridge?.invalidateSyncCache()
    configureRegion(persistable)
    resetPreDraftRetryState()
    applyTitleBarOverlay(persistable)
    // Clear any stale pre-drafts for excluded senders immediately when settings are saved
    const excluded = persistable.autopilot?.preDraftExcludedSenders || []
    let purgedAny = false
    for (const s of excluded) {
      if (s && !s.startsWith('@') && db.deletePreDraftsBySender(s) > 0) {
        purgedAny = true
      }
    }
    if (purgedAny) broadcastDataUpdated(['threads', 'settings'])
    return { ok: true }
  })
  ipcMain.handle('secrets:set', (_, key: string, value: string) => {
    if (typeof key !== 'string' || !ALLOWED_RENDERER_SECRET_KEY_RE.test(key)) {
      return { ok: false, error: 'Unauthorized secret key.' }
    }
    if (typeof value !== 'string' || !value.trim() || value.length > 8192) {
      return { ok: false, error: 'A secret must be a non-empty piece of text.' }
    }
    return secrets.trySet(key, value)
  })
  ipcMain.handle('secrets:has', (_, key: string) => {
    if (typeof key !== 'string' || !ALLOWED_RENDERER_SECRET_KEY_RE.test(key)) return false
    return secrets.has(key)
  })

  // ---- Accounts & Workspaces ----
  ipcMain.handle('accounts:list', () =>
    db.listAccounts().map((a) =>
      a.provider === 'imap' && !a.isDemo
        ? {
            ...a,
            hasSmtpPassword: secrets.has(`smtp_pass:${a.id}`),
            hasCaldavPassword: secrets.has(`caldav_pass:${a.id}`)
          }
        : a
    )
  )
  ipcMain.handle('accounts:clear-demo', () => {
    db.clearDemoAccounts()
    const currentSettings = db.getSettings()
    if (!currentSettings.demoDismissed) {
      db.saveSettings({ ...currentSettings, demoDismissed: true })
    }
    broadcastDataUpdated(['accounts', 'folders', 'threads', 'counts', 'calendar'])
    return { ok: true }
  })
  ipcMain.handle('accounts:restore-demo', () => {
    const currentSettings = db.getSettings()
    db.saveSettings({ ...currentSettings, demoDismissed: false })
    seedDemoDataIfEmpty(db)
    broadcastDataUpdated(['accounts', 'folders', 'threads', 'counts', 'calendar'])
    return { ok: true }
  })
  ipcMain.handle('accounts:import-google-oauth-json', async () => {
    const ownerWindow = BrowserWindow.getFocusedWindow() || mainWindow || undefined
    const dialogOptions: Electron.OpenDialogOptions = {
      title: 'Import Google Desktop OAuth JSON',
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
      properties: ['openFile']
    }
    const res = ownerWindow
      ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, cancelled: true }
    }
    try {
      const raw = await readFile(res.filePaths[0], 'utf8')
      const parsed = parseGoogleOAuthClientJson(raw)
      if (!parsed.ok) {
        return { ok: false, error: parsed.error }
      }
      secrets.set(GOOGLE_OAUTH_SECRET_KEY, parsed.clientSecret)
      const currentSettings = db.getSettings()
      const { googleOAuthClientSecret: _legacy, hasGoogleOAuthClientSecret: _flag, ...persistable } = currentSettings
      db.saveSettings({ ...persistable, googleOAuthClientId: parsed.clientId })
      broadcastDataUpdated(['settings'])
      return { ok: true, clientId: parsed.clientId }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not read the selected JSON file.'
      }
    }
  })
  ipcMain.handle('accounts:delete', async (event, id: string) => {
    const account = db.getAccount(id)
    if (!account) return { ok: false, error: 'Account not found.' }
    if (
      !(await confirmInMainProcess(event.sender, {
        message: `Remove ${account.email} from EveryBox?`,
        detail:
          'Its mail, calendars, AI drafts and reminders are removed from this computer. Mail on the server is not touched.',
        confirmLabel: 'Remove account'
      }))
    ) {
      return { ok: false, error: 'Removing the account was not confirmed.' }
    }
    // Stop active sync / IDLE watchers for this account before chunk-deleting its data
    await syncManager.stopAccount(id)
    // Best effort: ask Google to end this sign-in too, without holding up the removal
    const googleRefreshToken = extractGoogleRefreshToken(secrets.get(`google_tokens:${id}`))
    if (googleRefreshToken) {
      void fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: googleRefreshToken })
      }).catch(() => undefined)
    }
    secrets.delete(`google_tokens:${id}`)
    secrets.delete(microsoftSecretKey(id))
    secrets.delete(`imap_pass:${id}`)
    secrets.delete(`smtp_pass:${id}`)
    secrets.delete(`caldav_pass:${id}`)
    try {
      await db.deleteAccountChunked(id)
    } finally {
      syncManager.clearAccountDeleting(id)
    }
    tidySearchIndex(() => true)
    broadcastDataUpdated(['accounts', 'folders', 'threads', 'counts', 'calendar'])
    return { ok: true }
  })
  ipcMain.handle('accounts:update', async (event, account: Account) => {
    const prev = db.getAccount(account.id)
    if (!prev) return { ok: false, error: 'Account not found.' }
    // The saved password follows the account, so a new server would receive it on the
    // next sync. That needs a yes from the person, asked outside the page.
    const destinations = newCredentialDestinations(prev, account)
    if (
      destinations.length > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message: `Change the server for ${prev.email}?`,
        detail: `EveryBox will send this account's saved password to: ${destinations.join('; ')}. Only continue if you made this change yourself.`,
        confirmLabel: 'Change server'
      }))
    ) {
      return { ok: false, error: 'Server change was not confirmed.' }
    }
    db.upsertAccount(account)
    companionBridge?.invalidateSyncCache()
    if (prev && !prev.isEnabled && account.isEnabled) {
      askToShareWithAgents(event.sender, prev)
      db.updateAccountSyncState(account.id, 'idle')
      void syncManager.syncAccount(account.id)
    } else if (
      account.provider === 'outlook-local' &&
      (prev?.outlookFocusedMode || 'all') !== (account.outlookFocusedMode || 'all')
    ) {
      void syncManager.syncAccount(account.id)
    }
    broadcastDataUpdated(['accounts'])
    return { ok: true }
  })
  ipcMain.handle('accounts:edit', async (event, rawInput: unknown) =>
    editConnectedAccount(rawInput, {
      db,
      secrets,
      confirm: (opts) => confirmInMainProcess(event.sender, opts),
      onUpdated: ({ account, incomingChanged, calendarChanged, outlookModeChanged }) => {
        companionBridge?.invalidateSyncCache()
        broadcastDataUpdated(['accounts', 'folders'])
        if (incomingChanged || outlookModeChanged) {
          void syncManager
            .syncAccount(account.id, { ignoreGenericBackoff: true, ignoreRateLimit: true })
            .then(() => (calendarChanged ? calendarManager.syncAllCalendars({ forceFull: true }) : undefined))
            .then(() => broadcastDataUpdated(['accounts', 'calendar']))
        } else if (calendarChanged) {
          void calendarManager
            .syncAllCalendars({ forceFull: true })
            .then(() => broadcastDataUpdated(['calendar', 'accounts']))
        }
      }
    })
  )
  ipcMain.handle('accounts:reorder', (_, accountIds: string[]) => {
    db.reorderAccounts(accountIds)
    broadcastDataUpdated(['accounts'])
    return { ok: true }
  })

  // One browser sign-in at a time: starting another, or Cancel, ends the one that waits
  let signIn: AbortController | null = null
  const newSignIn = (): AbortSignal => {
    signIn?.abort()
    signIn = new AbortController()
    return signIn.signal
  }
  ipcMain.handle('accounts:discover-mail', async (_, emailOrDomain: unknown) =>
    discoverMailAccount(emailOrDomain)
  )
  ipcMain.handle('accounts:cancel-sign-in', () => signIn?.abort())
  ipcMain.handle('accounts:connect-gmail', async (event, loginHint?: unknown) => {
    const client = resolveGoogleClient(db.getSettings(), secrets)
    if (!client) {
      return {
        ok: false,
        error: 'Please enter your free Google Cloud Desktop OAuth Client ID and Secret in Settings › Accounts first.'
      }
    }
    try {
      const hint = typeof loginHint === 'string' && loginHint.trim() ? loginHint.trim() : undefined
      const { email, name, tokens } = await runGoogleOAuthLoopback(
        client.clientId,
        client.clientSecret,
        newSignIn(),
        hint
      )
      // Remove demo accounts when user connects first real account
      db.clearDemoAccounts()
      const existing = db.listAccounts().find((a) => a.email.toLowerCase() === email.toLowerCase())
      const id = existing?.id || `gmail-${randomUUID().slice(0, 8)}`
      const color = existing?.color || ACCOUNT_COLORS[db.listAccounts().length % ACCOUNT_COLORS.length]
      secrets.set(`google_tokens:${id}`, JSON.stringify(tokens))
      if (!existing?.isEnabled) {
        askToShareWithAgents(event.sender, { id, email })
      }
      db.upsertAccount({
        id,
        provider: 'gmail',
        name: existing?.name || name || email.split('@')[0],
        email,
        color,
        signatureHtml: existing?.signatureHtml ?? '',
        isEnabled: true,
        isDemo: false,
        calendarEnabled: true,
        syncStatus: 'syncing'
      })
      broadcastDataUpdated(['accounts', 'folders'])
      // Kick off mail + calendar sync in background
      void syncManager
        .syncAccount(id)
        .then(() => calendarManager.syncAllCalendars({ forceFull: true }))
        .then(() => broadcastDataUpdated(['calendar', 'accounts']))
      return { ok: true, accountId: id, email }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('accounts:connect-microsoft', async (event, loginHint?: unknown) => {
    const clientId = microsoftClientId(db.getSettings())
    if (!clientId) return { ok: false, needsClientId: true, error: 'This version of EveryBox needs a Microsoft Client ID first.' }
    try {
      const { email, name, tokens } = await runMicrosoftSignIn(clientId, typeof loginHint === 'string' ? loginHint : undefined, newSignIn())
      const existing = db.listAccounts().find((a) => !a.isDemo && a.email.toLowerCase() === email)
      if (existing && existing.provider !== 'microsoft') {
        return {
          ok: false,
          error: `${email} is already connected ${existing.provider === 'outlook-local' ? 'through Classic Outlook' : 'another way'}. Remove that account first to sign in with Microsoft instead.`
        }
      }
      db.clearDemoAccounts()
      const accounts = db.listAccounts()
      const id = existing?.id || `microsoft-${randomUUID().slice(0, 8)}`
      secrets.set(microsoftSecretKey(id), JSON.stringify(tokens))
      if (!existing?.isEnabled) askToShareWithAgents(event.sender, { id, email })
      db.upsertAccount({
        ...existing,
        id,
        provider: 'microsoft',
        name: existing?.name || name,
        email,
        color: existing?.color || ACCOUNT_COLORS[accounts.length % ACCOUNT_COLORS.length],
        signatureHtml: existing?.signatureHtml ?? '',
        isEnabled: true,
        isDemo: false,
        calendarEnabled: existing?.calendarEnabled ?? true,
        syncStatus: 'syncing'
      })
      broadcastDataUpdated(['accounts', 'folders'])
      void syncManager
        .syncAccount(id, { ignoreGenericBackoff: true })
        .then(() => calendarManager.syncAllCalendars({ forceFull: true }))
        .then(() => broadcastDataUpdated(['calendar', 'accounts']))
      return { ok: true, accountId: id, email }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('accounts:list-outlook-stores', () => listOutlookStores())
  ipcMain.handle(
    'accounts:connect-outlook-local',
    async (
      event,
      input: {
        name?: string
        email: string
        storeName: string
        calendarPath?: string
      }
    ) => {
      try {
        const email = input.email.trim().toLowerCase()
        const existing = db.listAccounts().find((a) => !a.isDemo && a.email.toLowerCase() === email)
        if (existing) {
          return { ok: false, error: `${email} is already connected in EveryBox.` }
        }
        const realCount = db.listAccounts().filter((a) => !a.isDemo).length
        const id = `acc-outlook-${randomUUID().slice(0, 8)}`
        const account: Account = {
          id,
          provider: 'outlook-local',
          name: input.name?.trim() || email.split('@')[0],
          email,
          color: ACCOUNT_COLORS[realCount % ACCOUNT_COLORS.length],
          signatureHtml: '',
          isEnabled: true,
          isDemo: false,
          imapHost: input.storeName || email,
          caldavUrl: input.calendarPath || undefined,
          calendarEnabled: true,
          syncStatus: 'syncing'
        }
        db.clearDemoAccounts()
        askToShareWithAgents(event.sender, account)
        db.upsertAccount(account)
        broadcastDataUpdated(['accounts', 'folders'])
        void syncManager
          .syncAccount(id)
          .then(() => calendarManager.syncAllCalendars())
          .then(() => broadcastDataUpdated(['calendar', 'accounts']))
        return { ok: true, accountId: id }
      } catch (err) {
        console.warn('[EveryBox Outlook COM] connect-outlook-local failed:', err)
        return { ok: false, error: describeOutlookComError(err).message }
      }
    }
  )

  ipcMain.handle(
    'accounts:add-imap',
    async (
      event,
      input: {
        name: string
        email: string
        password: string
        imapHost: string
        imapPort: number
        imapSecure: boolean
        smtpHost: string
        smtpPort: number
        smtpSecure: boolean
        smtpSeparateAuth?: boolean
        smtpUsername?: string
        smtpPassword?: string
        caldavUrl?: string
        caldavUsername?: string
        caldavPassword?: string
        icsFeedUrl?: string
      }
    ) => {
      const address = input.email.trim().toLowerCase()
      if (db.listAccounts().some((a) => !a.isDemo && a.email.toLowerCase() === address)) {
        return { ok: false, error: `${input.email.trim()} is already connected.` }
      }
      const normalizedCaldavUrl = normalizeCalDavUrl(input.caldavUrl)
      const normalizedIcsFeedUrl = normalizeIcsFeedUrl(input.icsFeedUrl)
      const calendarHost = input.caldavPassword ? null : mailPasswordCalendarHost(input.imapHost, normalizedCaldavUrl)
      if (
        calendarHost &&
        !(await confirmInMainProcess(event.sender, {
          message: `Send this account's mail password to ${calendarHost}?`,
          detail: `The calendar server you entered (${calendarHost}) is not your mail server (${input.imapHost}). EveryBox signs in to it with your mail password. Only continue if both belong to your mail provider.`,
          confirmLabel: 'Use this server'
        }))
      ) {
        return { ok: false, error: 'The calendar server was not confirmed. Remove its address to add the account without it.' }
      }
      // Google shows an App Password in four groups, and the spaces are not part of it
      const compact = input.password.replace(/\s/g, '')
      if (isGmailHost(input.imapHost) && /^[a-z]{16}$/i.test(compact)) input.password = compact
      const test = await testImapConnection({
        host: input.imapHost,
        port: input.imapPort,
        secure: input.imapSecure,
        user: input.email,
        pass: input.password
      })
      if (!test.ok) {
        const msg = connectionFailureMessage(test.error, input.imapHost)
        return { ok: false, error: msg, checks: [{ part: 'incoming' as const, status: 'error' as const, summary: msg }] }
      }

      const id = `imap-${randomUUID().slice(0, 8)}`
      const saved = secrets.trySet(`imap_pass:${id}`, input.password)
      if (!saved.ok) return saved
      db.clearDemoAccounts()
      const color = ACCOUNT_COLORS[db.listAccounts().length % ACCOUNT_COLORS.length]
      if (input.smtpSeparateAuth && input.smtpPassword) {
        secrets.set(`smtp_pass:${id}`, input.smtpPassword)
      }
      if (input.caldavPassword) {
        secrets.set(`caldav_pass:${id}`, input.caldavPassword)
      }

      askToShareWithAgents(event.sender, { id, email: input.email })
      const account: Account = {
        id,
        provider: 'imap',
        name: input.name || input.email.split('@')[0],
        email: input.email,
        color,
        signatureHtml: '',
        isEnabled: true,
        isDemo: false,
        imapHost: input.imapHost,
        imapPort: input.imapPort,
        imapSecure: input.imapSecure,
        smtpHost: input.smtpHost,
        smtpPort: input.smtpPort,
        smtpSecure: input.smtpSecure,
        smtpSeparateAuth: input.smtpSeparateAuth,
        smtpUsername: input.smtpUsername,
        caldavUrl: normalizedCaldavUrl,
        caldavUsername: input.caldavUsername,
        icsFeedUrl: normalizedIcsFeedUrl,
        calendarEnabled: true,
        syncStatus: 'syncing'
      }
      db.upsertAccount(account)
      broadcastDataUpdated(['accounts', 'folders'])
      void syncManager
        .syncAccount(id)
        .then(() => calendarManager.syncAllCalendars({ forceFull: true }))
        .then(() => broadcastDataUpdated(['calendar', 'accounts']))
      // Mail arriving says nothing about sending or calendar, so run both checks side by side within ~30s
      const { outgoingCheck, calendarCheck, sendError, calendarError } = await runOutgoingAndCalendarChecks({
        account,
        smtpPass: (input.smtpSeparateAuth && input.smtpPassword) || input.password,
        secrets
      })
      if (calendarError) {
        db.updateAccountCalendarSyncState(id, calendarError)
        broadcastDataUpdated(['accounts'])
      }
      const checks = [
        { part: 'incoming' as const, status: 'ok' as const, summary: 'Mail arrives' },
        ...(outgoingCheck ? [outgoingCheck] : []),
        calendarCheck
      ]
      return { ok: true, accountId: id, sendError, calendarError, checks }
    }
  )

  ipcMain.handle('workspaces:list', () => db.listWorkspaces())
  ipcMain.handle('workspaces:save', (_, ws: Workspace) => {
    db.upsertWorkspace(ws)
    return { ok: true }
  })
  ipcMain.handle('workspaces:delete', (_, id: string) => {
    db.deleteWorkspace(id)
    return { ok: true }
  })

  // ---- Mail Queries & Actions ----
  ipcMain.handle('folders:list', (_, accountIds?: string[]) => db.listFolders(accountIds))
  ipcMain.handle('folders:create', async (_, input: FolderCreateInput) => {
    const res = await syncManager.createFolder(input)
    if (res.ok) broadcastDataUpdated(['folders'])
    return res
  })
  ipcMain.handle('folders:rename', async (_, input: FolderRenameInput) => {
    const res = await syncManager.renameFolder(input)
    if (res.ok) broadcastDataUpdated(['folders'])
    return res
  })
  ipcMain.handle('folders:move', async (_, input: FolderMoveInput) => {
    const res = await syncManager.moveFolder(input)
    if (res.ok) broadcastDataUpdated(['folders'])
    return res
  })
  ipcMain.handle('folders:reorder', (_, accountId: string, orderedFolderIds: string[]) => {
    const res = syncManager.reorderFolders(accountId, orderedFolderIds)
    if (res.ok) broadcastDataUpdated(['folders'])
    return res
  })
  ipcMain.handle('folders:delete', async (event, input: FolderDeleteInput) => {
    if (
      input.moveMessagesToRole &&
      !['archive', 'inbox', 'trash'].includes(input.moveMessagesToRole)
    ) {
      return { ok: false, error: 'Invalid target folder role.' }
    }
    const preview = syncManager.getFolderDeletePreview(input.folderId)
    if (!preview) return { ok: false, error: 'Folder not found.' }
    const messages = `${preview.messageCount} message${preview.messageCount === 1 ? '' : 's'}`
    if (
      !(await confirmInMainProcess(event.sender, {
        message: `Delete the folder "${preview.folderName}"?`,
        detail: `${(input.strategy || preview.defaultStrategy) === 'delete-messages' ? `Its ${messages} are deleted too.` : `Its ${messages} are kept.`}${input.deleteChildren !== false && preview.childCount > 0 ? ` ${preview.childCount} folder${preview.childCount === 1 ? '' : 's'} inside it are deleted too.` : ''} The folder is deleted on the server as well. This cannot be undone.`,
        confirmLabel: 'Delete folder'
      }))
    ) {
      return { ok: false, error: 'Deleting the folder was not confirmed.' }
    }
    const res = await syncManager.deleteFolder(input)
    if (res.ok) broadcastDataUpdated(['folders', 'threads', 'counts'])
    return res
  })
  ipcMain.handle('folders:delete-preview', (_, folderId: string) => syncManager.getFolderDeletePreview(folderId))
  ipcMain.handle('folders:update-prefs', async (_, input: FolderPrefsInput) => {
    const res = await syncManager.updateFolderPrefs(input)
    if (res.ok) broadcastDataUpdated(['folders'])
    return res
  })
  ipcMain.handle('folders:sync-one', async (_, accountId: string, folderPath: string) => {
    const res = await syncManager.syncFolder(folderPath, [accountId])
    if (shouldBroadcastSyncFolder(res)) {
      broadcastDataUpdated(['threads', 'counts', 'folders'])
    }
    return res
  })
  ipcMain.handle('mail:counts', (_, accountIds?: string[]) => db.getMailboxCounts(accountIds))
  ipcMain.handle(
    'mail:list-threads',
    (_, opts: { accountIds?: string[]; mailbox: MailboxId; category?: 'all' | 'people' | 'updates'; folderName?: string }) =>
      db.listThreads(opts)
  )
  ipcMain.handle('mail:thread-state', (_, threadId: string) => {
    if (typeof threadId !== 'string' || !threadId.trim()) return null
    const meta = db.getThreadMetadata(threadId, { includeAttachments: true })
    return buildThreadStateFingerprint(meta, threadContentRevisions.get(threadId))
  })
  ipcMain.handle('mail:get-thread', (_, threadId: string) => {
    const detail = db.getThreadDetail(threadId)
    if (detail) {
      // Resolve missing cid: inline images in the background so switching emails is instant
      // instead of blocking on IMAP / Outlook COM / Gmail attachment network round-trips.
      const beforeHtml = detail.messages.map((m) => m.bodyHtml)
      const bgDetail = { ...detail, messages: detail.messages.map((m) => ({ ...m })) }
      void resolveInlineCidImagesForThread(bgDetail, db, secrets)
        .then((resolved) => {
          if (!resolved) return
          const changed = resolved.messages.some((m, idx) => m.bodyHtml !== beforeHtml[idx])
          if (changed) {
            threadContentRevisions.bump(threadId)
            broadcastDataUpdated(['threads'])
          }
        })
        .catch(() => {})
    }
    return detail
  })
  ipcMain.handle('mail:search', (_, query: string, accountIds?: string[], includeTrashAndJunk?: boolean) => {
    const parsed = parseNaturalLanguageSearch(query)
    const threads = db.searchThreads(parsed, accountIds, Boolean(includeTrashAndJunk))
    return { parsed, threads }
  })
  ipcMain.handle('mail:search-contacts', (_, query: string, limit?: number) =>
    db.searchContacts(query, limit)
  )
  ipcMain.handle('mail:delete-contact', (_, email: string) => {
    db.dismissContact(email)
    return { ok: true }
  })
  ipcMain.handle('mail:contact-count', () => db.getContactCount())
  ipcMain.handle('mail:harvest-contacts', async (_, accountId?: string) =>
    harvestContacts(db, secrets, accountId)
  )

  ipcMain.handle('mail:sync-all', async () => {
    const result = await syncManager.syncAllAccounts(true)
    await calendarManager.syncAllCalendars({ forceFull: true })
    broadcastDataUpdated(['threads', 'counts', 'accounts', 'folders', 'calendar'])
    return result
  })

  ipcMain.handle('mail:sync-folder', async (_, folderName: string, accountIds?: string[]) => {
    const res = await syncManager.syncFolder(folderName, accountIds)
    if (shouldBroadcastSyncFolder(res)) {
      broadcastDataUpdated(['threads', 'counts', 'folders'])
    }
    return res
  })

  ipcMain.handle('mail:set-read', async (event, threadIds: string[], isRead: boolean) => {
    db.setThreadRead(threadIds, isRead)
    broadcastDataUpdated(['threads', 'counts'], getMainWindowMutationExcludeOpts(event.sender))
    void syncManager.syncThreadMutationToRemote(threadIds, isRead ? 'read' : 'unread')
    return { ok: true, threadIds, isRead }
  })

  ipcMain.handle('mail:set-starred', async (event, threadIds: string[], isStarred: boolean) => {
    db.runTransaction(() => {
      db.setThreadStarred(threadIds, isStarred)
      if (isStarred) {
        for (const tid of threadIds) {
          recordHabitForThread(tid, 'star')
        }
      }
    })
    broadcastDataUpdated(['threads', 'counts'], getMainWindowMutationExcludeOpts(event.sender))
    void syncManager.syncThreadMutationToRemote(threadIds, isStarred ? 'star' : 'unstar')
    return { ok: true, threadIds, isStarred }
  })

  ipcMain.handle('mail:move', async (event, threadIds: string[], folderRole: Folder['role'], folderName?: string, undo?: boolean) => {
    if (!ALLOWED_FOLDER_ROLES.has(folderRole)) {
      return { ok: false, error: 'Invalid folder role.' }
    }
    const endMoveOp = stallLogger?.beginOperation('mail:move')
    try {
      const metadataByThreadId = new Map<string, ThreadDetail>()
      for (const tid of threadIds) {
        const meta = db.getThreadMetadata(tid, { includeDuplicates: true })
        if (meta) metadataByThreadId.set(tid, meta)
      }
      const snapshots = Array.from(metadataByThreadId.values()).map((d) =>
        moveSnapshot(d, undo === true ? db.messagesTrashedBefore(d.id) : undefined)
      )
      db.runTransaction(() => {
        db.moveThreads(threadIds, folderRole, folderName, { undo: undo === true })
        if (folderRole === 'archive') {
          for (const tid of threadIds) {
            recordHabitForThread(tid, 'archive', { threadMetadata: metadataByThreadId.get(tid) ?? null })
          }
        } else if (folderRole === 'trash') {
          for (const tid of threadIds) {
            recordHabitForThread(tid, 'trash', { threadMetadata: metadataByThreadId.get(tid) ?? null })
          }
        } else if (folderRole === 'custom' && folderName) {
          for (const tid of threadIds) {
            recordHabitForThread(tid, 'move_folder', {
              folderName,
              threadMetadata: metadataByThreadId.get(tid) ?? null
            })
          }
        }
      })
      broadcastDataUpdated(['threads', 'counts'], getMainWindowMutationExcludeOpts(event.sender))
      void syncManager.syncThreadMutationToRemote(threadIds, 'move', folderRole, snapshots, folderName)
      return {
        ok: true,
        threadIds,
        folderRole,
        folderName: folderName ?? null,
        undo: undo === true
      }
    } finally {
      endMoveOp?.()
    }
  })

  const areIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((id) => typeof id === 'string')
  ipcMain.handle('mail:mark-spam', (event, threadIds: string[], spam: boolean) => {
    if (!areIds(threadIds)) return { ok: false, error: 'No conversation was chosen.' }
    const { threadIds: ids, change, moved, snapshots } = markSpam(db, threadIds, spam === true)
    broadcastDataUpdated(['threads', 'counts'], getMainWindowMutationExcludeOpts(event.sender))
    void syncManager.syncThreadMutationToRemote(ids, 'move', spam === true ? 'junk' : 'inbox', snapshots)
    return { ok: true, change, moved }
  })
  ipcMain.handle(
    'mail:undo-spam',
    (_, moved: MovedMessage[], change: SenderRuleChange, wasSpam: boolean) => {
      if (
        !Array.isArray(moved) ||
        !moved.every((m) => typeof m?.id === 'string' && typeof m.threadId === 'string' && ALLOWED_FOLDER_ROLES.has(m.folderRole))
      ) {
        return { ok: false, error: 'Invalid message.' }
      }
      undoSpam(
        db,
        syncManager,
        moved,
        { added: parseSenderRules(change?.added), removed: parseSenderRules(change?.removed) },
        wasSpam === true
      )
      broadcastDataUpdated(['threads', 'counts'])
      return { ok: true }
    }
  )
  ipcMain.handle('sender-rules:list', () => getSenderRules(db))
  ipcMain.handle('sender-rules:remove', (_, sender: string) => {
    const rules = getSenderRules(db).filter((r) => r.sender !== sender)
    saveSenderRules(db, rules)
    return rules
  })

  ipcMain.handle(
    'mail:move-to-account',
    async (event, threadIds: string[], targetAccountId: string, folderRole: Folder['role'], folderName?: string) => {
      if (!Array.isArray(threadIds) || threadIds.length === 0) {
        return { ok: false, movedThreads: 0, movedMessages: 0, error: 'No threads selected.' }
      }
      if (typeof targetAccountId !== 'string' || !targetAccountId.trim()) {
        return { ok: false, movedThreads: 0, movedMessages: 0, error: 'Invalid destination account.' }
      }
      if (!['inbox', 'archive', 'trash', 'junk', 'custom'].includes(folderRole)) {
        return { ok: false, movedThreads: 0, movedMessages: 0, error: 'Invalid destination folder role.' }
      }
      const cleanIds = threadIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      if (cleanIds.length === 0) {
        return { ok: false, movedThreads: 0, movedMessages: 0, error: 'No threads selected.' }
      }
      const cleanTargetId = targetAccountId.trim()
      const cleanFolderName = typeof folderName === 'string' ? folderName.trim() || undefined : undefined
      const targetAccount = db.getAccount(cleanTargetId)
      if (targetAccount && targetAccount.isEnabled && targetAccount.provider !== 'outlook-local' && targetAccount.provider !== 'microsoft') {
        const crossDetails = cleanIds
          .map((id) => db.getThreadMetadata(id, { includeDuplicates: false }))
          .filter((d): d is NonNullable<typeof d> =>
            Boolean(d && d.messages.length > 0 && d.accountId !== targetAccount.id)
          )
        const sourceEmails = crossDetails.map((d) => db.getAccount(d.accountId)?.email || d.accountEmail)
        const prompt = buildCrossAccountMovePrompt({
          sourceEmails,
          targetAccount,
          targetFolderRole: folderRole,
          targetFolderName: cleanFolderName,
          threadCount: crossDetails.length,
          firstSubject: crossDetails[0]?.subject
        })
        if (prompt && !(await confirmInMainProcess(event.sender, prompt))) {
          return {
            ok: false,
            movedThreads: 0,
            movedMessages: 0,
            error: 'Moving mail to another account was not confirmed.'
          }
        }
      }
      return syncManager.moveThreadsToAccount(cleanIds, cleanTargetId, folderRole, cleanFolderName)
    }
  )

  ipcMain.handle('mail:snooze', async (_, threadIds: string[], untilMs: number | null) => {
    db.snoozeThreads(threadIds, untilMs)
    broadcastDataUpdated(['threads', 'counts'])
    return { ok: true }
  })

  ipcMain.handle(
    'mail:delete-permanently',
    async (event, threadIds: string[], opts?: { preserveSchedulingHolds?: boolean }) => {
    const plan = planPermanentDelete(
      threadIds
        .map((tid) => db.getThreadMetadata(tid, { includeDuplicates: true }))
        .filter((d): d is NonNullable<typeof d> => Boolean(d)),
      (accountId) => db.getAccount(accountId)?.provider === 'gmail'
    )
    const gmailLeft = plan.gmailToTrash.length + plan.gmailInTrash.length > 0
    const details = [...plan.forGood, ...plan.gmailDrafts]
    // Discarding the person's own draft needs no question; any other mail cannot be brought back
    const mail = details.filter((d) => !d.messages.every((m) => m.isDraft))
    if (
      mail.length > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message: `Permanently delete ${mail.length === 1 ? 'this conversation' : `${mail.length} conversations`}?`,
        detail: `"${mail[0].subject.slice(0, 80)}"${mail.length > 1 ? ` and ${mail.length - 1} more` : ''} will be deleted from the server too. This cannot be undone.${gmailLeft ? ' The Gmail conversations you selected are not deleted permanently.' : ''}`,
        confirmLabel: 'Delete permanently'
      }))
    ) {
      return { ok: false, error: 'Deleting was not confirmed.' }
    }
    // From Trash or Junk only the messages in that folder go; mail of the conversation filed elsewhere stays
    const idsIn = (role: Folder['role']): string[] => details.filter((d) => d.folderRole === role).map((d) => d.id)
    const wholeThreads = details.filter((d) => d.folderRole !== 'trash' && d.folderRole !== 'junk')
    const snapshots: ThreadMutationSnapshot[] = wholeThreads
      .map((d) => ({
        threadId: d.id,
        accountId: d.accountId,
        folderRole: d.folderRole,
        messageRemoteIds: d.messages.map((m) => m.remoteId),
        messageFolders: d.messages.map((m) => ({
          id: m.id,
          remoteId: m.remoteId,
          messageIdHeader: m.messageIdHeader,
          folderRole: m.folderRole,
          folderName: m.folderName
        }))
      }))
    const draftHoldIdsToRelease: string[] = []
    if (!opts?.preserveSchedulingHolds) {
      const seenHoldIds = new Set<string>()
      for (const d of details) {
        if (d.folderRole !== 'drafts' && !d.messages.every((m) => m.isDraft)) continue
        for (const b of db.listSchedulingHoldsByDraftKey(`draft:${d.id}`, d.accountId)) {
          if (!seenHoldIds.has(b.id)) {
            seenHoldIds.add(b.id)
            draftHoldIdsToRelease.push(b.id)
          }
        }
      }
    }
    db.runTransaction(() => {
      snapshots.push(...db.deleteMessagesInFolder(idsIn('trash'), 'trash'), ...db.deleteMessagesInFolder(idsIn('junk'), 'junk'))
      db.deleteThreadsPermanently(wholeThreads.map((d) => d.id))
      for (const d of details) {
        db.clearDraftAttachmentPaths(`draft:${d.id}`)
      }
    })
    if (draftHoldIdsToRelease.length > 0) {
      void Promise.allSettled(draftHoldIdsToRelease.map((id) => calendarManager.releaseSchedulingHolds(id))).then(() => {
        broadcastDataUpdated(['calendar', 'threads'])
      })
    }
    broadcastDataUpdated(['threads', 'counts'])
    void syncManager.syncThreadMutationToRemote(
      snapshots.map((s) => s.threadId),
      'delete',
      undefined,
      snapshots
    )
    // The page moves the first of these to Trash itself, with Undo
    return {
      ok: true,
      gmailToTrash: plan.gmailToTrash.map((d) => d.id),
      gmailInTrash: plan.gmailInTrash.map((d) => d.id),
      gmailDrafts: plan.gmailDrafts.map((d) => d.id)
    }
  })

  ipcMain.handle('mail:empty-folder', async (event, role: 'trash' | 'junk', accountIds?: string[]) => {
    if (role !== 'trash' && role !== 'junk') {
      return { ok: false, error: 'Only trash or junk folders can be emptied.' }
    }
    // Gmail empties its own Trash after 30 days and does not let EveryBox do it; junk there goes to Trash
    const gmailIds = new Set(db.listAccounts().filter((a) => a.provider === 'gmail').map((a) => a.id))
    const countsByAccount = db.countThreadsInFolderByAccount(role, accountIds)
    let totalFound = 0
    let targetCount = 0
    let gmailJunk = 0
    for (const [accId, cnt] of countsByAccount) {
      totalFound += cnt
      if (role === 'trash' && gmailIds.has(accId)) continue
      targetCount += cnt
      if (role === 'junk' && gmailIds.has(accId)) gmailJunk += cnt
    }
    const gmailLeft = targetCount < totalFound
    if (gmailLeft && targetCount === 0) return { ok: false, gmailLeft }
    const forGood = targetCount - gmailJunk
    const label = role === 'trash' ? 'Trash' : 'Junk'
    const from = accountIds?.length
      ? db.listAccounts().filter((a) => accountIds.includes(a.id)).map((a) => a.email).join(', ')
      : 'every account'
    if (
      targetCount > 0 &&
      !(await confirmInMainProcess(event.sender, {
        message: `Empty ${label}?`,
        detail: [
          forGood > 0 &&
            `${forGood} conversation${forGood === 1 ? '' : 's'} in ${label} for ${from} will be deleted permanently, on the server too. This cannot be undone.`,
          gmailJunk > 0 &&
            `${gmailJunk} conversation${gmailJunk === 1 ? '' : 's'} in Gmail will be moved to Trash, which Gmail empties after 30 days.`,
          gmailLeft && 'Mail in Gmail accounts stays: Gmail empties its Trash by itself after 30 days.'
        ]
          .filter(Boolean)
          .join(' '),
        confirmLabel: `Empty ${label}`
      }))
    ) {
      return { ok: false, error: `Emptying ${label} was not confirmed.` }
    }
    const accountsToDrain = new Set<string>()
    let lastProgressBroadcastAt = 0
    await db.deleteMessagesInFolderChunked({
      role,
      accountIds,
      excludeAccountIds: role === 'trash' ? Array.from(gmailIds) : undefined,
      onChunkSnapshotsInTx: (chunkSnapshots) => {
        for (const accId of syncManager.enqueueMutationSnapshotsInCurrentTx(chunkSnapshots, 'delete')) {
          accountsToDrain.add(accId)
        }
      },
      onChunkCommitted: () => {
        const now = Date.now()
        if (now - lastProgressBroadcastAt >= 350) {
          lastProgressBroadcastAt = now
          broadcastDataUpdated(['threads', 'counts'])
        }
      }
    })
    broadcastDataUpdated(['threads', 'counts'])
    for (const accId of accountsToDrain) {
      void syncManager.drainRemoteMutationOutbox(accId)
    }
    return { ok: true, gmailLeft }
  })

  const sanitizeOutgoingAttachments = async (
    atts?: ComposerAttachment[]
  ): Promise<{ ok: true; attachments: ComposerAttachment[] } | { ok: false; error: string }> => {
    if (!atts || atts.length === 0) return { ok: true, attachments: [] }
    const validated: ComposerAttachment[] = []
    for (const att of atts) {
      if (att.localPath) {
        const allowed = await isAuthorizedAttachmentPath(att.localPath)
        if (!allowed) {
          return {
            ok: false,
            error: `The attached file ${basename(att.filename || 'attachment')} is no longer where it was. Attach it again.`
          }
        }
        validated.push({ ...att, localPath: allowed })
      } else {
        validated.push(att)
      }
    }
    return { ok: true, attachments: validated }
  }

  const forwardedFiles = new ForwardedFiles(db, join(app.getPath('userData'), 'forwarded-files'), (source) =>
    resolveAttachmentToCache(source)
  )
  syncManager.setOnDraftAttachmentPathsCleared(async (paths) => {
    // Keep still-valid discarded draft attachment paths authorized in memory for this session
    // (like mail:scheduled-cancel) so clicking Undo on "Draft discarded" can still send or re-save them.
    for (const candidate of paths) {
      if (!candidate) continue
      const resolved = await realpath(candidate).catch(() => null)
      if (resolved && resolved === candidate) authorizedLocalAttachmentPaths.add(resolved)
    }
    // Delay deleting orphaned forwarded-files copies until the Undo window has passed.
    forwardedFiles.scheduleReleaseOrphaned(paths)
  })
  void forwardedFiles.sweep().catch(() => undefined)

  // A draft is saved without a file that is gone, and says so: refusing it would lose the whole letter.
  // A forwarded file that cannot be fetched now is not gone, so then the letter stays open instead.
  const savableAttachments = async (
    payload: Pick<SendEmailPayload, 'accountId' | 'attachments'>
  ): Promise<{ attachments: ComposerAttachment[]; missingFiles: string[] } | { error: string }> => {
    const attachments: ComposerAttachment[] = []
    const missingFiles: string[] = []
    for (const file of payload.attachments || []) {
      const one = await outgoingAttachments({ ...payload, attachments: [file] } as SendEmailPayload).catch(() => null)
      if (one?.ok) attachments.push(...one.attachments)
      else if (one && file.forwardOf && !file.localPath) return { error: one.error }
      else missingFiles.push(basename(file.filename || 'attachment'))
    }
    return { attachments, missingFiles }
  }

  // What a message that is sent or saved carries: approved paths, and forwarded files brought onto disk.
  // Sample accounts send nothing and their sample files do not exist.
  const outgoingAttachments = async (payload: SendEmailPayload): ReturnType<typeof sanitizeOutgoingAttachments> => {
    const checked = await sanitizeOutgoingAttachments(payload.attachments)
    if (!checked.ok || db.getAccount(payload.accountId)?.isDemo) return checked
    return forwardedFiles.attach(checked.attachments)
  }

  // Called when a forward opens, so its files are here before the original can be archived or deleted
  ipcMain.handle('mail:prepare-forwarded-files', async (_, raw: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (!Array.isArray(raw)) return { ok: false, error: 'Invalid forwarded files.' }
    for (const item of raw) {
      try {
        await forwardedFiles.keep(parseForwardOf(item))
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    return { ok: true }
  })

  ipcMain.handle('mail:send', async (_, rawPayload: unknown) => {
    const payload = parseSendEmailPayload(rawPayload)
    const attCheck = await outgoingAttachments(payload)
    if (!attCheck.ok) return { ok: false, error: attCheck.error }
    const safePayload: SendEmailPayload = { ...payload, attachments: attCheck.attachments }
    const res = await syncManager.sendEmail(safePayload, { confirm: true })
    if (res.ok) {
      db.recordSentRecipients(safePayload.accountId, safePayload.to, safePayload.cc, safePayload.bcc)
      if (payload.draftThreadId) {
        db.clearDraftAttachmentPaths(`draft:${payload.draftThreadId}`, safePayload.accountId)
      }
      const holdIdSet = new Set<string>(payload.schedulingHoldBatchIds || [])
      if (payload.draftThreadId) {
        for (const b of db.listSchedulingHoldsByDraftKey(`draft:${payload.draftThreadId}`, safePayload.accountId)) {
          holdIdSet.add(b.id)
        }
      }
      if (payload.threadId && payload.draftRemoteId) {
        for (const b of db.listSchedulingHoldsByDraftKey(`reply:${payload.threadId}`, safePayload.accountId)) {
          holdIdSet.add(b.id)
        }
      }
      const holdBatchIds = Array.from(holdIdSet)
      if (holdBatchIds.length > 0) {
        if (res.scheduledId) {
          const rebound = db.rebindDraftSchedulingHolds(
            holdBatchIds,
            safePayload.accountId,
            `scheduled:${res.scheduledId}`,
            safePayload.subject,
            [...safePayload.to, ...(safePayload.cc || [])]
          )
          if (rebound > 0) broadcastDataUpdated(['calendar', 'threads'])
        } else {
          const updatedHolds = db.finalizeSchedulingHoldsOnSend({
            batchIds: holdBatchIds,
            accountId: safePayload.accountId,
            threadId: payload.threadId || null,
            subject: safePayload.subject,
            recipients: [...safePayload.to, ...(safePayload.cc || [])],
            sentAt: Date.now()
          })
          if (updatedHolds > 0) broadcastDataUpdated(['calendar', 'threads'])
        }
      }
    }
    if (res.ok && payload.threadId) {
      const preDraft = db.getPreDraft(payload.threadId)
      if (preDraft && (preDraft.status === 'ready' || !preDraft.status)) {
        db.updatePreDraftStatus(payload.threadId, 'promoted')
        recordHabitForThread(payload.threadId, 'draft_accepted')
      }
      recordHabitForThread(payload.threadId, 'reply')
    }
    return res
  })
  ipcMain.handle(
    'mail:discard-draft',
    async (_, accountId: string, draftRemoteId: string, opts?: { preserveSchedulingHolds?: boolean }) => {
      const acct = String(accountId)
      const remote = String(draftRemoteId)
      const draftThreadId = !opts?.preserveSchedulingHolds ? db.getDraftThreadIdByRemoteId(acct, remote) : null
      const res = await syncManager.discardDraft(acct, remote)
      if (res.ok && draftThreadId) {
        const seen = new Set<string>()
        const toRelease: string[] = []
        for (const key of [`draft:${draftThreadId}`, `reply:${draftThreadId}`]) {
          for (const b of db.listSchedulingHoldsByDraftKey(key, acct)) {
            if (!seen.has(b.id)) {
              seen.add(b.id)
              toRelease.push(b.id)
            }
          }
        }
        if (toRelease.length > 0) {
          void Promise.allSettled(toRelease.map((id) => calendarManager.releaseSchedulingHolds(id))).then(() => {
            broadcastDataUpdated(['calendar', 'threads'])
          })
        }
      }
      return res
    }
  )
  ipcMain.handle('mail:save-draft', async (_, rawPayload: unknown) => {
    const payload = parseSendEmailPayload(rawPayload)
    const acc = db.getAccount(payload.accountId)
    if (!acc) return { ok: false, error: 'Account not found' }
    const files = await savableAttachments(payload)
    if ('error' in files) return { ok: false, error: files.error }
    const { attachments, missingFiles } = files
    const safePayload: SendEmailPayload = { ...payload, attachments }

    const existingDraftDetail = payload.draftThreadId ? db.getThreadMetadata(payload.draftThreadId) : null
    const existingDraftMsg =
      existingDraftDetail?.accountId === acc.id
        ? existingDraftDetail.messages.find((m) => isOpenDraft(m) && m.isDraft && m.remoteId === payload.draftRemoteId) ??
          existingDraftDetail.messages.find((m) => isOpenDraft(m) && m.isDraft)
        : undefined
    const prevDraftThreadId = existingDraftMsg ? existingDraftDetail!.id : undefined
    const prevDraftRemoteId =
      (payload.draftRemoteId && db.hasDraftMessage(acc.id, payload.draftRemoteId)
        ? payload.draftRemoteId
        : undefined) || existingDraftMsg?.remoteId

    let draftRemoteId = prevDraftRemoteId || `local-draft-${randomUUID()}`
    let draftThreadId = prevDraftThreadId || draftRemoteId
    let draftMessageId = existingDraftMsg?.id || draftRemoteId

    if (!acc.isDemo) {
      if (acc.provider === 'gmail') {
        try {
          const settings = db.getSettings()
          const auth = getAuthorizedGoogleClient(
            acc.id,
            settings,
            secrets
          )
          if (auth) {
            const remoteThreadId =
              payload.threadId?.includes('|')
                ? payload.threadId.split('|')[1]
                : prevDraftThreadId?.includes('|')
                  ? prevDraftThreadId.split('|')[1]
                  : undefined
            const upserted = await upsertGmailDraft(acc, auth, safePayload, {
              remoteMessageId: prevDraftRemoteId && !prevDraftRemoteId.startsWith('local-draft-') ? prevDraftRemoteId : undefined,
              remoteThreadId
            })
            draftRemoteId = upserted.messageId
            draftThreadId = `${acc.id}|${upserted.threadId || upserted.messageId}`
            draftMessageId = `${acc.id}|${upserted.messageId}`
          }
        } catch {
          // Offline or transient Gmail error: keep local draft safely persisted in SQLite
        }
      } else if (acc.provider === 'imap') {
        try {
          const prevUid =
            prevDraftRemoteId && !prevDraftRemoteId.startsWith('local-draft-') ? Number(prevDraftRemoteId) : undefined
          const upserted = await upsertImapDraft(acc, secrets, safePayload, {
            previousUid: prevUid && Number.isFinite(prevUid) && prevUid > 0 ? prevUid : undefined,
            db
          })
          if (upserted.ok && upserted.uid) {
            draftRemoteId = String(upserted.uid)
            draftThreadId = prevDraftThreadId && !prevDraftThreadId.startsWith('local-draft-')
              ? prevDraftThreadId
              : `${acc.id}|draft-${upserted.uid}`
            draftMessageId = makeImapMessageId(
              acc.id,
              'drafts',
              upserted.path || 'Drafts',
              upserted.uid,
              upserted.uidValidity
            )
          }
        } catch {
          // Offline or transient IMAP error: keep local draft safely persisted in SQLite
        }
      } else if (acc.provider === 'outlook-local') {
        try {
          const upserted = await sendOrSaveOutlookComMessage(
            acc,
            { ...safePayload, draftRemoteId: prevDraftRemoteId },
            'draft'
          )
          if (upserted.ok && upserted.draftRemoteId) {
            draftRemoteId = upserted.draftRemoteId
            draftThreadId = prevDraftThreadId && !prevDraftThreadId.startsWith('local-draft-')
              ? prevDraftThreadId
              : `${acc.id}|${upserted.draftRemoteId}`
            draftMessageId = `${acc.id}|${upserted.draftRemoteId}`
          }
        } catch {
          // Outlook COM unavailable: keep local draft safely persisted in SQLite
        }
      } else if (acc.provider === 'microsoft') {
        try {
          const saved = await saveMicrosoftDraft(
            createGraphClient(acc.id, secrets),
            safePayload,
            prevDraftRemoteId && !prevDraftRemoteId.startsWith('local-draft-') ? prevDraftRemoteId : undefined
          )
          draftRemoteId = saved.id
          draftThreadId = `${acc.id}|${saved.conversationId}`
          draftMessageId = `${acc.id}|${saved.id}`
        } catch {
          // Offline or transient Microsoft error: keep local draft safely persisted in SQLite
        }
      }
    }

    // If an existing draft row was promoted to a new remote/thread id, remove the old local copy to avoid duplicates.
    // Only the draft itself: a reply is saved in a conversation that holds other mail.
    if (existingDraftMsg && prevDraftThreadId && prevDraftThreadId !== draftThreadId) {
      db.removeLocalMessages([{ id: existingDraftMsg.id, thread_id: prevDraftThreadId }])
      db.clearDraftAttachmentPaths(`draft:${prevDraftThreadId}`, acc.id)
    } else if (prevDraftRemoteId && prevDraftRemoteId !== draftRemoteId) {
      db.removeLocalMessagesByRemoteIds(acc.id, [prevDraftRemoteId], 'drafts')
    }

    const now = Date.now()
    const toAddrs = (payload.to || []).filter(Boolean).map((e) => ({ name: '', email: e }))
    const ccAddrs = (payload.cc || []).filter(Boolean).map((e) => ({ name: '', email: e }))
    const bccAddrs = (payload.bcc || []).filter(Boolean).map((e) => ({ name: '', email: e }))
    const plain = (payload.bodyText || '').trim()
    const safeHtmlFallback = `<p>${escapeDraftHtmlText(plain).replace(/\r?\n/g, '<br/>')}</p>`
    const remoteThreadKey = draftThreadId.includes('|') ? draftThreadId.split('|')[1] : draftThreadId

    db.upsertMessageAndThread(
      {
        id: draftMessageId,
        accountId: acc.id,
        threadId: draftThreadId,
        remoteId: draftRemoteId,
        messageIdHeader: payload.replyToMessageId,
        from: { name: acc.name, email: acc.email },
        to: toAddrs,
        cc: ccAddrs,
        bcc: bccAddrs,
        subject: payload.subject || '(No subject)',
        snippet: plain.slice(0, 180) || '(Draft)',
        bodyText: plain,
        bodyHtml: payload.bodyHtml || safeHtmlFallback,
        date: now,
        isRead: true,
        isStarred: false,
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        labels: ['DRAFT'],
        category: 'people',
        hasAttachments: Boolean(safePayload.attachments && safePayload.attachments.length > 0),
        attachments: (safePayload.attachments || []).map((a) => ({
          id: a.id || `${draftMessageId}|att-${randomUUID().slice(0, 8)}`,
          messageId: draftMessageId,
          filename: sanitizeAttachmentFilename(a.filename),
          mimeType: a.mimeType,
          size: a.size,
          isInline: false,
          localPath: a.localPath,
          remoteAttachmentId: a.remoteAttachmentId
        })),
        trackersBlocked: 0
      },
      remoteThreadKey
    )
    const draftLocalPaths = (safePayload.attachments || [])
      .map((a) => a.localPath)
      .filter((p): p is string => Boolean(p))
    db.replaceDraftAttachmentPaths(`draft:${draftThreadId}`, acc.id, draftLocalPaths)
    if (payload.schedulingHoldBatchIds && payload.schedulingHoldBatchIds.length > 0) {
      const nextDraftKey = payload.threadId ? `reply:${payload.threadId}` : `draft:${draftThreadId}`
      db.rebindDraftSchedulingHolds(
        payload.schedulingHoldBatchIds,
        acc.id,
        nextDraftKey,
        payload.subject,
        [...safePayload.to, ...(safePayload.cc || [])]
      )
    }
    broadcastDataUpdated(['threads', 'counts'])
    return {
      ok: true,
      draftId: draftMessageId,
      draftThreadId,
      draftRemoteId,
      localOnly: !acc.isDemo && isLocalOnlyDraft(draftRemoteId),
      ...(missingFiles.length > 0 && { missingFiles })
    }
  })

  ipcMain.handle('composer:autosave-get', (_, draftKey: string, accountId?: string) => {
    if (!draftKey || typeof draftKey !== 'string') return null
    return db.getComposerAutosave(draftKey, accountId)
  })

  ipcMain.handle(
    'composer:autosave-save',
    async (
      _,
      input: {
        draftKey: string
        accountId: string
        to: string[]
        cc: string[]
        bcc: string[]
        subject: string
        bodyHtml: string
        bodyText: string
        attachments?: ComposerAttachment[]
        quotedMessageJson?: string
        quotedMessageUnchanged?: boolean
        quotedMessageHash?: string
      }
    ): Promise<{ ok: boolean; id?: string; updatedAt?: number; needsFullQuote?: boolean; error?: string }> => {
      if (!input || typeof input.draftKey !== 'string' || !input.draftKey || typeof input.accountId !== 'string' || !input.accountId) {
        return { ok: false, error: 'Invalid composer autosave payload.' }
      }
      if (!db.getAccount(input.accountId)) {
        return { ok: false, error: 'Account not found.' }
      }
      const attachments: ComposerAttachment[] = []
      for (const file of input.attachments || []) {
        const one = await sanitizeOutgoingAttachments([file])
        if (one.ok) attachments.push(...one.attachments)
      }
      const saved = db.upsertComposerAutosaveCompact({
        draftKey: input.draftKey,
        accountId: input.accountId,
        to: Array.isArray(input.to) ? input.to.map(String) : [],
        cc: Array.isArray(input.cc) ? input.cc.map(String) : [],
        bcc: Array.isArray(input.bcc) ? input.bcc.map(String) : [],
        subject: typeof input.subject === 'string' ? input.subject : '',
        bodyHtml: typeof input.bodyHtml === 'string' ? input.bodyHtml : '',
        bodyText: typeof input.bodyText === 'string' ? input.bodyText : '',
        attachments,
        quotedMessageJson: typeof input.quotedMessageJson === 'string' ? input.quotedMessageJson : undefined,
        quotedMessageUnchanged: input.quotedMessageUnchanged === true,
        quotedMessageHash: typeof input.quotedMessageHash === 'string' ? input.quotedMessageHash : undefined
      })
      if (!saved.ok) {
        return { ok: false, needsFullQuote: saved.needsFullQuote }
      }
      const localPaths = attachments
        .map((a) => a.localPath)
        .filter((p): p is string => Boolean(p))
      db.replaceDraftAttachmentPaths(`autosave:${input.draftKey}`, input.accountId, localPaths)
      // Return compact metadata only — never echo multi-MB draft/quoted HTML back across IPC
      return { ok: true, id: saved.id, updatedAt: saved.updatedAt }
    }
  )

  ipcMain.handle('composer:autosave-delete', (_, draftKey: string, accountId?: string) => {
    if (!draftKey || typeof draftKey !== 'string') return { ok: true }
    db.deleteComposerAutosave(draftKey, accountId)
    return { ok: true }
  })

  ipcMain.handle('dialog:pick-attachments', async (): Promise<ComposerAttachment[]> => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const opts: Electron.OpenDialogOptions = {
      title: 'Attach files',
      properties: ['openFile', 'multiSelections']
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || res.filePaths.length === 0) return []

    const mimeByExt: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.txt': 'text/plain',
      '.csv': 'text/csv',
      '.zip': 'application/zip'
    }

    const out: ComposerAttachment[] = []
    for (const filePath of res.filePaths) {
      try {
        const canonicalPath = await realpath(filePath)
        const info = await stat(canonicalPath)
        const ext = extname(canonicalPath).toLowerCase()
        authorizedLocalAttachmentPaths.add(canonicalPath)
        out.push({
          id: `local-att-${randomUUID().slice(0, 8)}`,
          filename: basename(canonicalPath),
          mimeType: mimeByExt[ext] || 'application/octet-stream',
          size: info.size,
          localPath: canonicalPath
        })
      } catch {
        // skip unreadable file
      }
    }
    return out
  })

  interface AttachmentLookupInput {
    accountId: string
    filename: string
    mimeType?: string
    localPath?: string
    remoteMessageId?: string
    remoteAttachmentId?: string
    folderRole?: Folder['role']
    folderName?: string
  }

  const resolveAttachmentToCache = async (
    input: AttachmentLookupInput
  ): Promise<{ ok: true; filePath: string; safeName: string; marked: boolean } | { ok: false; error: string }> => {
    let safeName = sanitizeAttachmentFilename(input.filename)
    if (!extname(safeName) && input.mimeType) {
      const inferred = extensionFromMimeType(input.mimeType)
      if (inferred) {
        safeName = sanitizeAttachmentFilename(`${safeName}${inferred}`)
      }
    }
    if (input.localPath) {
      const allowedPath = await isAuthorizedAttachmentPath(input.localPath)
      if (!allowedPath) {
        return { ok: false, error: 'Blocked access to unauthorized local attachment path.' }
      }
      // A file the person picked in a file dialog is their own, not email content; a forwarded file is not
      const picked =
        (authorizedLocalAttachmentPaths.has(allowedPath) || db.isDraftAttachmentPathAuthorized(allowedPath)) &&
        !(await forwardedFiles.holds(allowedPath))
      const marked = picked || (await applyMarkOfTheWeb(allowedPath))
      return { ok: true, filePath: allowedPath, safeName, marked }
    }
    const account = db.getAccount(input.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    // A mail server can give an IMAP message's number to another message later, so its file is kept under the stored message
    const remoteMessageId =
      account.provider === 'imap' && input.remoteMessageId
        ? JSON.stringify(db.db.prepare('SELECT id FROM messages WHERE account_id = ? AND remote_id = ? ORDER BY id').all(account.id, input.remoteMessageId))
        : input.remoteMessageId
    // The folder is a hex digest and the sanitized name has no separators, so neither leaves the cache
    const dest = join(ATTACHMENT_CACHE_DIR, attachmentCacheKey({ ...input, remoteMessageId, filename: safeName }), safeName) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    await mkdir(dirname(dest), { recursive: true })

    const cached = await stat(dest).then(
      (info) => info.size > 0,
      () => false
    )
    if (!cached) {
      if (account.provider === 'gmail' && input.remoteMessageId && input.remoteAttachmentId) {
        const settings = db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          secrets
        )
        if (!auth) return { ok: false, error: 'Gmail authorization missing.' }
        const buf = await fetchGmailAttachment(auth, input.remoteMessageId, input.remoteAttachmentId)
        if (buf.length === 0) return { ok: false, error: 'Attachment was empty.' }
        await writeFile(dest, buf)
      } else if (account.provider === 'microsoft' && input.remoteMessageId && input.remoteAttachmentId) {
        const buf = await fetchMicrosoftAttachment(createGraphClient(account.id, secrets), input.remoteMessageId, input.remoteAttachmentId)
        if (buf.length === 0) return { ok: false, error: 'Attachment was empty.' }
        await writeFile(dest, buf)
      } else if (account.provider === 'imap' && input.remoteMessageId) {
        const uid = Number(input.remoteMessageId)
        const buf = await fetchImapAttachment(account, secrets, {
          uid,
          folderRole: input.folderRole,
          folderName: input.folderName,
          filename: input.filename,
          db
        })
        if (!buf || buf.length === 0) {
          return { ok: false, error: 'Could not download attachment from IMAP server.' }
        }
        await writeFile(dest, buf)
      } else if (account.provider === 'outlook-local' && input.remoteMessageId) {
        const res = await saveOutlookComAttachment(input.remoteMessageId, input.filename, dest)
        if (!res.ok) return { ok: false, error: res.error || 'Could not export attachment from Outlook.' }
      } else {
        return { ok: false, error: 'Attachment could not be resolved for this message.' }
      }
    }
    return { ok: true, filePath: dest, safeName, marked: await applyMarkOfTheWeb(dest) }
  }

  // A paired phone reads attachments through the same resolver as the desktop window, and the files
  // it sends wait in the app's own data folder so a scheduled message still has them after a restart
  companionBridge.setFileAccess({
    resolveAttachment: (input) => resolveAttachmentToCache(input),
    uploadDir: join(app.getPath('userData'), 'companion-uploads')
  })

  // Copies into dir under the first free name ("name", "name (1)", ...). COPYFILE_EXCL creates
  // and claims the name in one step, so a file that appears in the meantime is never overwritten.
  const copyToFreeName = async (source: string, dir: string, safeName: string): Promise<string> => {
    const ext = extname(safeName)
    const stem = ext ? safeName.slice(0, -ext.length) : safeName
    for (let n = 0; n < 1000; n++) {
      // dir is Downloads or a folder the person chose; the sanitized name has no separators
      const target = join(dir, n === 0 ? safeName : `${stem} (${n})${ext}`) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      const copied = await copyFile(source, target, constants.COPYFILE_EXCL).then(
        () => true,
        (err: NodeJS.ErrnoException) => {
          if (err.code === 'EEXIST') return false
          throw err
        }
      )
      if (copied) return target
    }
    throw new Error(`No free file name for ${safeName}.`)
  }

  ipcMain.handle(
    'mail:open-attachment',
    async (
      _,
      input: AttachmentLookupInput & Pick<ComposerAttachment, 'forwardOf'>
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const kept = input.forwardOf ? await forwardedFiles.keep(parseForwardOf(input.forwardOf)) : null
        const resolved = kept
          ? { ok: true as const, filePath: kept, marked: await applyMarkOfTheWeb(kept) }
          : await resolveAttachmentToCache(input)
        if (!resolved.ok) return resolved
        // Judge the file that will actually open, not the name the page supplied for it
        const ext = extname(resolved.filePath).toLowerCase()
        if (!OPENS_DIRECTLY.has(ext) || !resolved.marked) {
          shell.showItemInFolder(resolved.filePath)
          return {
            ok: false,
            error: resolved.marked
              ? `Files of type ${ext || '(none)'} are not opened directly from email. Shown in its folder instead.`
              : 'Windows could not mark this file as downloaded from the internet, so it was not opened. Shown in its folder instead.'
          }
        }
        const err = await shell.openPath(resolved.filePath)
        return err ? { ok: false, error: err } : { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  ipcMain.handle(
    'mail:download-attachment',
    async (
      _,
      input: AttachmentLookupInput & { revealInFolder?: boolean }
    ): Promise<{ ok: boolean; filePath?: string; filename?: string; error?: string }> => {
      try {
        const resolved = await resolveAttachmentToCache(input)
        if (!resolved.ok) return resolved
        const downloadsDir = app.getPath('downloads')
        await mkdir(downloadsDir, { recursive: true })
        const target = await copyToFreeName(resolved.filePath, downloadsDir, resolved.safeName)
        await applyMarkOfTheWeb(target)
        if (input.revealInFolder) {
          shell.showItemInFolder(target)
        }
        return { ok: true, filePath: target, filename: basename(target) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  ipcMain.handle(
    'mail:save-attachment-as',
    async (
      event,
      input: AttachmentLookupInput
    ): Promise<{ ok: boolean; cancelled?: boolean; filePath?: string; error?: string }> => {
      try {
        const parentWin = BrowserWindow.fromWebContents(event.sender) || mainWindow
        const safeName = sanitizeAttachmentFilename(input.filename)
        const dialogOpts: Electron.SaveDialogOptions = {
          title: 'Save Attachment As',
          defaultPath: join(app.getPath('downloads'), safeName)
        }
        const pick = parentWin
          ? await dialog.showSaveDialog(parentWin, dialogOpts)
          : await dialog.showSaveDialog(dialogOpts)
        if (pick.canceled || !pick.filePath) {
          return { ok: false, cancelled: true }
        }
        const resolved = await resolveAttachmentToCache(input)
        if (!resolved.ok) return resolved
        await copyFile(resolved.filePath, pick.filePath)
        await applyMarkOfTheWeb(pick.filePath)
        return { ok: true, filePath: pick.filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  ipcMain.handle(
    'mail:save-all-attachments',
    async (
      event,
      inputs: AttachmentLookupInput[]
    ): Promise<{ ok: boolean; cancelled?: boolean; savedCount?: number; folderPath?: string; error?: string }> => {
      try {
        if (!Array.isArray(inputs) || inputs.length === 0) {
          return { ok: false, error: 'No attachments to save.' }
        }
        const parentWin = BrowserWindow.fromWebContents(event.sender) || mainWindow
        const dialogOpts: Electron.OpenDialogOptions = {
          title: `Save ${inputs.length} Attachments`,
          defaultPath: app.getPath('downloads'),
          properties: ['openDirectory', 'createDirectory']
        }
        const pick = parentWin
          ? await dialog.showOpenDialog(parentWin, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts)
        if (pick.canceled || pick.filePaths.length === 0) {
          return { ok: false, cancelled: true }
        }
        const folderPath = pick.filePaths[0]
        let savedCount = 0
        for (const item of inputs) {
          const resolved = await resolveAttachmentToCache(item)
          if (resolved.ok) {
            const target = await copyToFreeName(resolved.filePath, folderPath, resolved.safeName)
            await applyMarkOfTheWeb(target)
            savedCount++
          }
        }
        if (savedCount === 0) {
          return { ok: false, error: 'Could not save any attachments.' }
        }
        return { ok: true, savedCount, folderPath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )
  ipcMain.handle('mail:subscriptions', (_, accountIds?: string[]) => db.listSubscriptions(accountIds))
  ipcMain.handle('mail:scheduled-list', (_, accountIds?: string[]) => db.listScheduledEmails(accountIds))
  ipcMain.handle('mail:scheduled-cancel', (_, id: string) => {
    if (syncManager.isSendingScheduled(id)) return { ok: false, error: 'This message is already being sent.' }
    const item = db.cancelScheduledEmail(id)
    if (!item) return { ok: false, error: 'This message has already been sent or cancelled.' }
    // Its files go into the draft it becomes, so they can still be attached until the app closes
    for (const att of item.attachments || []) if (att.localPath) authorizedLocalAttachmentPaths.add(att.localPath)
    db.clearDraftAttachmentPaths(`scheduled:${id}`)
    const schedulingHoldBatchIds = db
      .listSchedulingHoldsByDraftKey(`scheduled:${id}`, item.accountId)
      .map((b) => b.id)
    broadcastDataUpdated(['threads', 'counts'])
    return { ok: true, ...(schedulingHoldBatchIds.length > 0 ? { schedulingHoldBatchIds } : {}) }
  })
  ipcMain.handle('mail:scheduled-retry', (_, id: string) => {
    db.retryScheduledEmail(id)
    broadcastDataUpdated()
    void syncManager.processScheduledEmails()
    return { ok: true }
  })
  ipcMain.handle('mail:outbox-list', (_, accountIds?: string[]) =>
    db.listRemoteMutations({ accountIds, status: 'failed' })
  )
  ipcMain.handle('mail:outbox-retry', async (_, id?: string) => {
    if (id) {
      db.retryRemoteMutation(id)
    } else {
      db.retryFailedRemoteMutations()
    }
    broadcastDataUpdated()
    await syncManager.drainRemoteMutationOutbox()
    broadcastDataUpdated()
    return { ok: true }
  })
  ipcMain.handle('mail:outbox-dismiss', (_, id?: string) => {
    if (id) {
      db.deleteRemoteMutation(id)
    } else {
      for (const item of db.listRemoteMutations({ status: 'failed' })) {
        db.deleteRemoteMutation(item.id)
      }
    }
    broadcastDataUpdated()
    return { ok: true }
  })
  ipcMain.handle('app:network-online', async () => {
    await syncManager.handleNetworkReconnect()
    return { ok: true }
  })

  // ---- Snippets ----
  ipcMain.handle('snippets:list', () => db.listSnippets())
  ipcMain.handle('snippets:save', (_, s: Snippet) => {
    db.upsertSnippet(s)
    return { ok: true }
  })
  ipcMain.handle('snippets:delete', (_, id: string) => {
    db.deleteSnippet(id)
    return { ok: true }
  })

  // ---- Combined Calendar ----
  ipcMain.handle('calendar:list', (_, startAt: number, endAt: number, accountIds?: string[]) =>
    calendarManager.listEvents(startAt, endAt, accountIds)
  )
  ipcMain.handle('calendar:meeting-prep', (_, eventId: string, accountIds?: string[]) => {
    if (typeof eventId !== 'string' || !eventId.trim()) return null
    const scoped = Array.isArray(accountIds)
      ? accountIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : undefined
    return db.getMeetingPrep(eventId.trim(), {
      accountIds: scoped && scoped.length > 0 ? scoped : undefined
    })
  })
  ipcMain.handle('calendar:meeting-prep-summaries', (_, eventIds: string[], accountIds?: string[]) => {
    if (!Array.isArray(eventIds)) return {}
    const cleanIds = eventIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 12)
    const scoped = Array.isArray(accountIds)
      ? accountIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : undefined
    return db.getMeetingPrepSummaries(cleanIds, scoped && scoped.length > 0 ? scoped : undefined)
  })
  ipcMain.handle(
    'calendar:find-for-invite',
    (_, input: { accountId: string; uid?: string; startAt?: number; title?: string }) =>
      calendarManager.findEventForInvite(input.accountId, input.uid, input.startAt, input.title)
  )
  ipcMain.handle('calendar:sync', async () => {
    const res = await calendarManager.syncAllCalendars({ forceFull: true })
    broadcastDataUpdated(['calendar', 'accounts'])
    return res
  })
  ipcMain.handle('calendar:sync-range', async (_, startAt: number, endAt: number, accountIds?: string[]) => {
    const res = await calendarManager.syncRange(startAt, endAt, accountIds)
    if (res.synced > 0) broadcastDataUpdated()
    return res
  })
  ipcMain.handle('calendar:create', async (_, payload: CreateCalendarEventPayload) => {
    const res = await calendarManager.createEvent(payload)
    broadcastDataUpdated(['calendar'])
    return res
  })
  ipcMain.handle('calendar:update', async (_, payload: UpdateCalendarEventPayload) => {
    const res = await calendarManager.updateEvent(payload)
    if (res.ok) broadcastDataUpdated(['calendar'])
    return res
  })
  ipcMain.handle(
    'calendar:respond-event',
    async (_, eventId: string, response: CalendarRsvpStatus): Promise<CalendarRsvpResult> => {
      const res = await calendarManager.respondToEvent(eventId, response)
      if (res.ok) broadcastDataUpdated()
      return res
    }
  )
  ipcMain.handle(
    'calendar:respond-invite',
    async (_, threadId: string, messageId: string, response: CalendarRsvpStatus): Promise<CalendarRsvpResult> => {
      const res = await calendarManager.respondToInvite(threadId, messageId, response)
      if (res.ok) broadcastDataUpdated()
      return res
    }
  )
  ipcMain.handle(
    'calendar:propose-new-time',
    async (_, threadId: string, messageId: string, proposal: ProposeNewTimePayload): Promise<ProposeNewTimeResult> => {
      if (typeof threadId !== 'string' || typeof messageId !== 'string' || typeof proposal !== 'object' || !proposal) {
        return { ok: false, error: 'Invite not found.' }
      }
      const res = await calendarManager.proposeNewTime(threadId, messageId, {
        startAt: Number(proposal.startAt),
        endAt: Number(proposal.endAt),
        comment: typeof proposal.comment === 'string' ? proposal.comment : undefined
      })
      if (res.ok) broadcastDataUpdated(['threads'])
      return res
    }
  )
  ipcMain.handle(
    'calendar:forward-invite',
    async (_, threadId: string, messageId: string, payload: ForwardInvitePayload) => {
      if (typeof threadId !== 'string' || typeof messageId !== 'string' || typeof payload !== 'object' || !payload) {
        return { ok: false, error: 'Invite not found.' }
      }
      const res = await calendarManager.forwardInvite(threadId, messageId, {
        to: Array.isArray(payload.to) ? payload.to.filter((v): v is string => typeof v === 'string') : [],
        note: typeof payload.note === 'string' ? payload.note : undefined
      })
      if (res.ok) broadcastDataUpdated(['threads'])
      return res
    }
  )
  ipcMain.handle('calendar:add-invite', async (_, threadId: string, messageId: string) => {
    const res = await calendarManager.addInvite(threadId, messageId)
    if (res.ok) broadcastDataUpdated(['calendar'])
    return res
  })
  const confirmedCalendarDeletes = new Map<string, number>()
  // What was confirmed for one date is not a yes to deleting its whole series
  const calendarDeleteKey = (eventId: string, onlyThisDate: boolean): string => `${onlyThisDate ? 'date' : 'all'}:${eventId}`
  const consumeConfirmedCalendarDelete = (eventId: string): boolean => {
    const now = Date.now()
    for (const [id, exp] of confirmedCalendarDeletes) {
      if (exp <= now) confirmedCalendarDeletes.delete(id)
    }
    const expiresAt = confirmedCalendarDeletes.get(eventId)
    if (expiresAt && expiresAt > now) {
      confirmedCalendarDeletes.delete(eventId)
      return true
    }
    return false
  }
  const countCalDavSeries = (ev: { accountId: string; source: string; caldavObjectUrl?: string; startAt: number } | null): number => {
    if (!ev || ev.source !== 'caldav' || !ev.caldavObjectUrl) return 0
    return db
      .listCalendarEvents(
        ev.startAt - 365 * 24 * 3600_000,
        ev.startAt + 365 * 24 * 3600_000,
        [ev.accountId]
      )
      .filter((other) => other.caldavObjectUrl === ev.caldavObjectUrl).length
  }

  ipcMain.handle('calendar:remove-cancelled-invite', async (event, threadId: string, messageId: string) => {
    const message = db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (message && invite) {
      const account = db.getAccount(message.accountId)
      const storedEvent = invite.calendarEventId ? db.getCalendarEventById(invite.calendarEventId) : null
      const prompt = buildCancelledInviteRemovePrompt({
        invite,
        account,
        storedEvent,
        caldavSeriesCount: inviteDateOf(invite.rawIcs) === undefined ? countCalDavSeries(storedEvent) : 0
      })
      if (prompt && !(await confirmInMainProcess(event.sender, prompt))) {
        return { ok: false, error: 'Removing was not confirmed.' }
      }
    }
    const res = await calendarManager.removeCancelledInvite(threadId, messageId)
    if (res.ok) broadcastDataUpdated(['calendar'])
    return res
  })
  ipcMain.handle('calendar:confirm-delete', async (event, eventIds: string[], onlyThisDate?: boolean) => {
    const uniqueIds = Array.isArray(eventIds)
      ? Array.from(new Set(eventIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
      : []
    if (uniqueIds.length === 0) return { ok: true }
    // Only an event that was looked at here is settled; one the store does not have is asked about when deleted
    const items = uniqueIds
      .map((id) => {
        const storedEvent = db.getCalendarEventById(id)
        if (!storedEvent) return null
        return {
          event: storedEvent,
          account: db.getAccount(storedEvent.accountId),
          caldavSeriesCount: countCalDavSeries(storedEvent),
          onlyThisDate: onlyThisDate === true
        }
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    const prompt = buildRemoteCalendarBatchDeletePrompt(items)
    if (prompt && !(await confirmInMainProcess(event.sender, prompt))) {
      return { ok: false, error: 'Deleting was not confirmed.' }
    }
    const expiresAt = Date.now() + 60_000
    for (const { event: storedEvent } of items) {
      confirmedCalendarDeletes.set(calendarDeleteKey(storedEvent.id, onlyThisDate === true), expiresAt)
    }
    return { ok: true }
  })
  ipcMain.handle('calendar:delete', async (event, eventId: string, onlyThisDate?: boolean) => {
    const preConfirmed = consumeConfirmedCalendarDelete(calendarDeleteKey(eventId, onlyThisDate === true))
    if (!preConfirmed) {
      const storedEvent = db.getCalendarEventById(eventId)
      if (storedEvent) {
        const account = db.getAccount(storedEvent.accountId)
        const prompt = buildRemoteCalendarDeletePrompt({
          event: storedEvent,
          account,
          caldavSeriesCount: countCalDavSeries(storedEvent),
          onlyThisDate: onlyThisDate === true
        })
        if (prompt && !(await confirmInMainProcess(event.sender, prompt))) {
          return { ok: false, error: 'Deleting was not confirmed.' }
        }
      }
    }
    const res = await calendarManager.deleteEvent(eventId, onlyThisDate === true)
    if (res.ok) broadcastDataUpdated(['calendar'])
    return res
  })
  ipcMain.handle('calendar:import-ics', async (_, accountId: string) => {
    const pick = await dialog.showOpenDialog({
      title: 'Import iCalendar (.ics) File',
      properties: ['openFile'],
      filters: [{ name: 'iCalendar Files', extensions: ['ics'] }]
    })
    if (pick.canceled || pick.filePaths.length === 0) {
      return { ok: false, imported: 0, cancelled: true }
    }
    try {
      const filePath = pick.filePaths[0]
      const text = await readFile(filePath, 'utf8')
      const label = basename(filePath).replace(/\.ics$/i, '')
      const res = calendarManager.importIcsText(accountId, text, label)
      if (res.ok) broadcastDataUpdated(['calendar'])
      return res
    } catch (err) {
      return { ok: false, imported: 0, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('calendar:export-ics', async (_, accountIds?: string[]) => {
    const save = await dialog.showSaveDialog({
      title: 'Export Calendar (.ics)',
      defaultPath: 'everybox-calendar.ics',
      filters: [{ name: 'iCalendar Files', extensions: ['ics'] }]
    })
    if (save.canceled || !save.filePath) {
      return { ok: false, count: 0, cancelled: true }
    }
    try {
      const { ics, count } = calendarManager.exportIcs(accountIds)
      await writeFile(save.filePath, ics, 'utf8')
      return { ok: true, count, filePath: save.filePath }
    } catch (err) {
      return { ok: false, count: 0, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('calendar:outlook-list', () => calendarManager.listOutlookCalendars())
  ipcMain.handle('calendar:outlook-import', async (_, accountId: string, folderPath: string) => {
    const res = await calendarManager.importOutlookCalendar(accountId, folderPath)
    if (res.ok) broadcastDataUpdated(['calendar'])
    return res
  })
  ipcMain.handle(
    'calendar:createFromImplicitEvent',
    async (
      _,
      input: {
        accountId: string
        threadId?: string
        event: ImplicitCalendarEvent
      }
    ): Promise<{ ok: boolean; id?: string; error?: string }> => {
      try {
        const res = await calendarManager.createEventFromImplicit(input)
        if (res.ok) broadcastDataUpdated(['calendar'])
        return res
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )
  ipcMain.handle('calendar:mark-implicit-added', (_, threadId: string, eventId: string) => {
    const ok = db.markImplicitEventAdded(threadId, eventId)
    if (ok) broadcastDataUpdated()
    return { ok }
  })
  ipcMain.handle('calendar:create-scheduling-holds', async (_, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { ok: false, created: 0, failed: 0, error: 'Invalid scheduling hold payload.' }
    }
    const p = rawPayload as Record<string, unknown>
    const accountId = typeof p.accountId === 'string' ? p.accountId.trim() : ''
    const threadId = typeof p.threadId === 'string' && p.threadId.trim() ? p.threadId.trim() : null
    if (threadId) {
      const thread = db.getThreadMetadata(threadId)
      if (!thread || thread.accountId !== accountId) {
        return { ok: false, created: 0, failed: 0, error: 'Conversation does not match the selected account.' }
      }
    }
    const res = await calendarManager.createSchedulingHolds({
      accountId,
      threadId,
      draftKey: typeof p.draftKey === 'string' ? p.draftKey : null,
      sentAt: typeof p.sentAt === 'number' && Number.isFinite(p.sentAt) ? p.sentAt : null,
      subject: typeof p.subject === 'string' ? p.subject : '',
      recipients: Array.isArray(p.recipients) ? p.recipients.filter((v): v is string => typeof v === 'string') : [],
      title: typeof p.title === 'string' ? p.title : '',
      timeZone: typeof p.timeZone === 'string' ? p.timeZone : undefined,
      secondaryTimeZone: typeof p.secondaryTimeZone === 'string' ? p.secondaryTimeZone : null,
      slots: Array.isArray(p.slots)
        ? p.slots
            .filter((s): s is { startAt: number; endAt: number } => Boolean(s && typeof s === 'object'))
            .slice(0, 20)
            .map((s) => ({ startAt: Number(s.startAt), endAt: Number(s.endAt) }))
        : []
    })
    if (res.created > 0) broadcastDataUpdated(['calendar', 'threads'])
    return res
  })
  ipcMain.handle('calendar:list-scheduling-holds', (_, threadId: unknown) => {
    if (typeof threadId !== 'string' || !threadId.trim()) return []
    return db.listSchedulingHoldsForThread(threadId)
  })
  ipcMain.handle('calendar:list-draft-scheduling-holds', (_, draftKey: unknown, accountId?: unknown) => {
    if (typeof draftKey !== 'string' || !draftKey.trim()) return []
    return db.listSchedulingHoldsByDraftKey(
      draftKey,
      typeof accountId === 'string' && accountId.trim() ? accountId : undefined
    )
  })
  ipcMain.handle(
    'calendar:rebind-draft-scheduling-holds',
    (
      _,
      rawBatchIds: unknown,
      rawAccountId: unknown,
      rawNextDraftKey: unknown,
      rawSubject?: unknown,
      rawRecipients?: unknown
    ) => {
      const batchIds = Array.isArray(rawBatchIds)
        ? rawBatchIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 20)
        : []
      const accountId = typeof rawAccountId === 'string' ? rawAccountId.trim() : ''
      const nextDraftKey = typeof rawNextDraftKey === 'string' ? rawNextDraftKey.trim().slice(0, 200) : ''
      if (batchIds.length === 0 || !accountId || !nextDraftKey) return 0
      const subject = typeof rawSubject === 'string' ? rawSubject : undefined
      const recipients = Array.isArray(rawRecipients)
        ? rawRecipients.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).slice(0, 100)
        : undefined
      return db.rebindDraftSchedulingHolds(batchIds, accountId, nextDraftKey, subject, recipients)
    }
  )
  ipcMain.handle('calendar:confirm-scheduling-hold', async (_, rawPayload: unknown) => {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { ok: false, error: 'Invalid hold confirmation payload.' }
    }
    const p = rawPayload as Record<string, unknown>
    const res = await calendarManager.confirmSchedulingHold({
      batchId: typeof p.batchId === 'string' ? p.batchId : '',
      eventId: typeof p.eventId === 'string' ? p.eventId : '',
      title: typeof p.title === 'string' ? p.title : undefined,
      attendees: Array.isArray(p.attendees) ? p.attendees.filter((v): v is string => typeof v === 'string') : undefined,
      description: typeof p.description === 'string' ? p.description : undefined,
      sendUpdates: p.sendUpdates === 'none' ? 'none' : 'all'
    })
    if (res.ok) broadcastDataUpdated(['calendar', 'threads'])
    return res
  })
  ipcMain.handle('calendar:release-scheduling-holds', async (_, batchId: unknown) => {
    if (typeof batchId !== 'string' || !batchId.trim()) {
      return { ok: false, releasedCount: 0, failedCount: 0, error: 'Hold batch not found.' }
    }
    const res = await calendarManager.releaseSchedulingHolds(batchId)
    if (res.releasedCount > 0 || res.ok) broadcastDataUpdated(['calendar', 'threads'])
    return res
  })

  // ---- AI Suite ----
  ipcMain.handle(
    'ai:detect-local',
    (
      _,
      overrides?: {
        localOpenAiUrl?: string
        ollamaUrl?: string
        lmStudioUrl?: string
        forceRefresh?: boolean
        force?: boolean
      }
    ) => {
      const ai = db.getSettings().ai
      const saved = [ai.localOpenAiUrl, ai.ollamaUrl, ai.lmStudioUrl]
      return detectLocalAI(
        ai,
        secrets,
        overrides
          ? {
              localOpenAiUrl: localAiDetectUrl(overrides.localOpenAiUrl, saved),
              ollamaUrl: localAiDetectUrl(overrides.ollamaUrl, saved),
              lmStudioUrl: localAiDetectUrl(overrides.lmStudioUrl, saved),
              forceRefresh: overrides.forceRefresh === true || overrides.force === true
            }
          : undefined
      )
    }
  )
  ipcMain.handle('ai:auto-detect-and-select', async (event) => {
    const currentSettings = db.getSettings()
    const status = await detectLocalAI(currentSettings.ai, secrets, { forceRefresh: true })
    const picked = selectFirstRunningLocalAI(status, currentSettings.ai)
    if (picked) {
      if (!(await confirmLocalAi(picked, (opts) => confirmInMainProcess(event.sender, opts)))) {
        return { ok: true, configured: false, declined: true, status }
      }
      db.saveSettings({
        ...db.getSettings(),
        aiAutoDetectDone: true,
        ai: picked.ai
      })
      broadcastDataUpdated(['settings'])
      return { ok: true, configured: true, providerLabel: picked.providerLabel, status }
    }
    if (!currentSettings.aiAutoDetectDone) {
      db.saveSettings({ ...currentSettings, aiAutoDetectDone: true })
    }
    return { ok: true, configured: false, status }
  })
  ipcMain.handle(
    'ai:ask',
    async (
      event,
      question: string,
      accountIds?: string[],
      askedAbout?: unknown,
      history?: unknown,
      requestId?: unknown
    ) => {
      const about = askedAbout as { subject?: unknown; text?: unknown } | undefined
      const cleanHistory: AssistantHistoryTurn[] | undefined = Array.isArray(history)
        ? history
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .slice(-6)
            .map((item) => ({
              question: typeof item.question === 'string' ? item.question.slice(0, 400) : '',
              answer: typeof item.answer === 'string' ? item.answer.slice(0, 600) : '',
              referencedThreadIds: Array.isArray(item.referencedThreadIds)
                ? item.referencedThreadIds.filter((id): id is string => typeof id === 'string').slice(0, 20)
                : undefined,
              referencedEventIds: Array.isArray(item.referencedEventIds)
                ? item.referencedEventIds.filter((id): id is string => typeof id === 'string').slice(0, 20)
                : undefined
            }))
        : undefined
      const streamReqId = typeof requestId === 'string' && requestId.trim() ? requestId.trim().slice(0, 80) : null
      const coalescer = streamReqId
        ? createAIStreamCoalescer({
            requestId: streamReqId,
            kind: 'assistant',
            emit: (payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send('ai:stream', payload)
              }
            }
          })
        : null
      let streamSettled = false
      try {
        const res = await askInboxAssistant(
          question,
          accountIds,
          db,
          secrets,
          about && typeof about.subject === 'string' && typeof about.text === 'string'
            ? { subject: about.subject.slice(0, 500), text: about.text.slice(0, 2000) }
            : undefined,
          cleanHistory,
          coalescer ? (delta) => coalescer.push(delta) : undefined
        )
        if (!res.ok && res.error) {
          streamSettled = true
          coalescer?.error(res.error)
        }
        return res
      } catch (err) {
        streamSettled = true
        coalescer?.error(err instanceof Error ? err.message : 'Assistant request failed.')
        throw err
      } finally {
        if (!streamSettled) {
          coalescer?.done()
        }
      }
    }
  )
  ipcMain.handle('ai:summarize', async (_, threadId: string, forceRefresh?: boolean) => {
    const header = db.getThreadHeader(threadId)
    const meta = db.getThreadAiMeta(threadId)
    const cachedSummary =
      !forceRefresh && meta?.summary && !meta.summary.unconfigured && (!header || meta.updatedAt >= header.lastMessageAt)
        ? meta.summary
        : null
    const summary = await summarizeThread(threadId, db, secrets, { cachedSummary, forceRefresh })
    if (summary && !summary.unconfigured && !summary.providerLabel.startsWith('AI Error')) {
      db.updateThreadAiSummary(threadId, summary)
    }
    return summary
  })
  ipcMain.handle(
    'ai:draft',
    (_, opts: { accountId: string; threadId?: string; recipientEmails?: string[]; instruction: string; voiceProfileId?: string }) =>
      draftVoiceMatchedReply({ ...opts, db, secrets })
  )

  // ---- Decision AI & Thread Triage ----
  ipcMain.handle(
    'ai:saveDecisionApiKey',
    (_, provider: 'jev' | 'openrouter' | 'gemini' | 'openai', apiKey: string) => {
      if (typeof provider !== 'string' || !Object.hasOwn(DECISION_SECRET_KEYS, provider)) {
        return { ok: false, error: 'Unknown decision AI provider.' }
      }
      const secretKey = DECISION_SECRET_KEYS[provider]
      const trimmed = (apiKey || '').trim()
      if (trimmed) return secrets.trySet(secretKey, trimmed)
      secrets.delete(secretKey)
      return { ok: true }
    }
  )
  ipcMain.handle('ai:testDecisionProvider', (_, override?: Partial<DecisionAISettings>) => {
    const settings = db.getSettings()
    const mergedAi = override
      ? {
          ...settings.ai,
          decision: {
            enabled: true,
            provider: 'auto' as const,
            ...settings.ai.decision,
            ...(typeof override.provider === 'string' ? { provider: override.provider } : {}),
            ...(typeof override.model === 'string' ? { model: override.model } : {})
          }
        }
      : settings.ai
    return testDecisionProvider(mergedAi, readDecisionApiKeys(secrets), secrets)
  })
  ipcMain.handle('ai:getThreadMeta', (_, threadId: string) => db.getThreadAiMeta(threadId))
  ipcMain.handle('ai:getThreadMetaBatch', (_, threadIds: string[]) => db.getThreadAiMetaBatch(threadIds))
  ipcMain.handle('ai:reclassifyThread', (_, threadId: string) => triageWorker.classifyThreadNow(threadId, true))
  ipcMain.handle('ai:dismissPreDraft', (_, threadId: string) => {
    db.updatePreDraftStatus(threadId, 'dismissed')
    recordHabitForThread(threadId, 'draft_dismissed')
    broadcastDataUpdated(['threads'])
    return { ok: true }
  })

  // ---- Reminders ----
  ipcMain.handle('reminders:list', (_, accountIds?: string[]) => db.listReminders(accountIds))
  ipcMain.handle('reminders:create', (_, payload: CreateReminderPayload) => {
    const reminder = db.createReminder(randomUUID(), payload)
    broadcastDataUpdated(['reminders'])
    return reminder
  })
  ipcMain.handle('reminders:complete', (_, id: string) => {
    db.completeReminder(id)
    broadcastDataUpdated(['reminders'])
    return { ok: true }
  })
  ipcMain.handle('reminders:snooze', (_, id: string, dueAt: number) => {
    db.snoozeReminder(id, dueAt)
    broadcastDataUpdated(['reminders'])
    return { ok: true }
  })
  ipcMain.handle('reminders:delete', (_, id: string) => {
    db.deleteReminder(id)
    broadcastDataUpdated(['reminders'])
    return { ok: true }
  })

  // ---- AI Pre-Drafts ----
  ipcMain.handle('predrafts:list', () => db.listPreDrafts())
  ipcMain.handle('predrafts:get', (_, threadId: string) => db.getPreDraft(threadId))
  ipcMain.handle(
    'predrafts:generate',
    async (
      event,
      opts: { threadId: string; accountId: string; instruction?: string; voiceProfileId?: string; requestId?: string }
    ) => {
      const detail = db.getThreadMetadata(opts.threadId)
      const streamReqId =
        typeof opts.requestId === 'string' && opts.requestId.trim() ? opts.requestId.trim().slice(0, 80) : null
      const coalescer = streamReqId
        ? createAIStreamCoalescer({
            requestId: streamReqId,
            kind: 'draft',
            emit: (payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send('ai:stream', payload)
              }
            }
          })
        : null
      let streamSettled = false
      try {
        const res = await draftVoiceMatchedReply({
          accountId: opts.accountId,
          threadId: opts.threadId,
          instruction: opts.instruction || 'Write a concise, natural, voice-matched reply to this email.',
          voiceProfileId: opts.voiceProfileId,
          onToken: coalescer ? (delta) => coalescer.push(delta) : undefined,
          db,
          secrets
        })
        if (res.error || !res.draft) {
          streamSettled = true
          coalescer?.error(res.error || 'Could not generate draft')
          return {
            ok: false,
            error: res.error || 'Could not generate draft',
            providerLabel: res.providerLabel,
            unconfigured: res.unconfigured,
            retryable: res.retryable,
            usedCloudFailover: res.usedCloudFailover
          }
        }
        const subj = detail?.subject
          ? detail.subject.startsWith('Re:')
            ? detail.subject
            : `Re: ${detail.subject}`
          : 'Re:'
        const latestMsg = detail?.messages[latestMessageIndex(detail.messages)]
        const pd: ThreadPreDraft = {
          threadId: opts.threadId,
          accountId: opts.accountId,
          subject: subj,
          body: res.draft,
          providerLabel: res.providerLabel,
          ...(res.usedCloudFailover ? { usedCloudFailover: true } : {}),
          createdAt: Date.now(),
          messageId: latestMsg?.id,
          status: 'ready',
          source: 'manual'
        }
        db.upsertPreDraft(pd)
        broadcastDataUpdated(['threads'])
        return { ok: true, preDraft: pd, usedCloudFailover: res.usedCloudFailover }
      } catch (err) {
        streamSettled = true
        coalescer?.error(err instanceof Error ? err.message : 'Could not generate draft')
        throw err
      } finally {
        if (!streamSettled) {
          coalescer?.done()
        }
      }
    }
  )
  ipcMain.handle('predrafts:delete', (_, threadId: string) => {
    db.deletePreDraft(threadId)
    broadcastDataUpdated(['threads'])
    return { ok: true }
  })
  ipcMain.handle('predrafts:delete-by-sender', (_, senderEmail: string) => {
    const removed = db.deletePreDraftsBySender(senderEmail)
    broadcastDataUpdated(['threads'])
    return { ok: true, removed }
  })
  ipcMain.handle('predrafts:clear-all', () => {
    db.clearAllPreDrafts()
    broadcastDataUpdated(['threads'])
    return { ok: true }
  })

  // ---- Autopilot Rules & Logs ----
  // A paired phone uses the same assistant and rule compiler as this window
  companionBridge.setAssistantAccess({
    ask: (question, accountIds, about, history, phone) =>
      askInboxAssistant(question, accountIds, db, secrets, about, history, undefined, phone),
    compileRule: (prompt) => compileNaturalLanguageRule(prompt, db, secrets),
    ruleSaved: (ruleId) => clearProcessedRuleCache(ruleId)
  })
  ipcMain.handle('autopilot:list-rules', () => db.listAutopilotRules())
  ipcMain.handle('autopilot:compile-rule', (_, prompt: string) => compileNaturalLanguageRule(prompt, db, secrets))
  ipcMain.handle('autopilot:preview-rule', (_, raw: unknown) => {
    const rule = parseAutopilotRule(raw)
    return previewAutopilotRule(rule, db, secrets)
  })
  ipcMain.handle('autopilot:save-rule', (_, raw: unknown) => {
    const rule = parseAutopilotRule(raw)
    const saved: AutopilotRule = { ...rule, id: rule.id || randomUUID(), createdAt: rule.createdAt || Date.now() }
    db.upsertAutopilotRule(saved)
    clearProcessedRuleCache(saved.id)
    broadcastDataUpdated(['habits'])
    return saved
  })
  ipcMain.handle(
    'autopilot:update-rule',
    (
      _,
      ruleId: string,
      patch: Partial<Pick<AutopilotRule, 'name' | 'prompt' | 'enabled' | 'conditions' | 'actions'>>
    ) => {
      const res = updateAutopilotRule(ruleId, patch, db)
      if (res.ok) broadcastDataUpdated()
      return res
    }
  )
  ipcMain.handle('autopilot:toggle-rule', (_, id: string, enabled: boolean) => {
    db.toggleAutopilotRule(id, enabled)
    broadcastDataUpdated(['habits'])
    return { ok: true }
  })
  ipcMain.handle('autopilot:delete-rule', async (event, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'Invalid rule ID.' }
    const rule = db.listAutopilotRules().find((r) => r.id === id)
    if (!rule) return { ok: false, error: 'Autopilot rule not found.' }
    if (!(await confirmInMainProcess(event.sender, buildAutopilotRuleDeletePrompt(rule)))) {
      return { ok: false, error: 'Deleting the Autopilot rule was not confirmed.' }
    }
    db.deleteAutopilotRule(id)
    broadcastDataUpdated(['habits'])
    return { ok: true }
  })
  ipcMain.handle('autopilot:run-now', () =>
    runAutopilotPass(db, secrets, () => broadcastDataUpdated(['threads', 'counts', 'habits']), syncManager)
  )
  ipcMain.handle('mail:waiting-on-you', (_, accountIds?: string[], useAI?: boolean) =>
    getWaitingOnYouItems(db, secrets, accountIds, Boolean(useAI))
  )
  ipcMain.handle('autopilot:list-logs', (_, limit?: number) => db.listAutopilotLogs(limit))
  const undoAutopilotLogEntry = async (
    logId: string,
    opts?: { pauseRule?: boolean; fallbackThreadId?: string; fallbackUndoAction?: string }
  ): Promise<{ ok: boolean; error?: string }> => {
    const res = await undoAutopilotLog(logId, db, syncManager, opts)
    if (res.ok) broadcastDataUpdated(['threads', 'counts', 'habits'])
    return res
  }

  ipcMain.handle('autopilot:undoLog', (_, logId: string, pauseRule?: boolean) =>
    undoAutopilotLogEntry(logId, { pauseRule })
  )
  ipcMain.handle('autopilot:undo-log', (_, logId: string, threadId?: string, undoAction?: string) =>
    undoAutopilotLogEntry(logId, { fallbackThreadId: threadId, fallbackUndoAction: undoAction })
  )

  // ---- Habit Learning & Rule Suggestions ----
  ipcMain.handle('habits:listSuggestions', (_, status?: 'pending' | 'accepted' | 'dismissed' | 'all') =>
    db.listHabitSuggestions(status)
  )
  ipcMain.handle('habits:getSuggestionSamples', (_, id: string, limit?: number) =>
    db.getHabitSuggestionSamples(id, limit)
  )
  ipcMain.handle('habits:acceptSuggestion', async (_, id: string) => {
    const res = await acceptHabitSuggestion(db, secrets, id)
    if (res.ok) broadcastDataUpdated(['habits'])
    return res
  })
  ipcMain.handle('habits:dismissSuggestion', (_, id: string) => {
    const res = dismissHabitSuggestion(db, id)
    if (res.ok) broadcastDataUpdated(['habits'])
    return res
  })
  ipcMain.handle('habits:listSenderProfiles', (_, limit?: number) => db.listSenderProfiles(limit))
  ipcMain.handle(
    'habits:setSenderPreference',
    (_, senderEmail: string, preference: SenderPreference, locked = true) => {
      const profile = db.setSenderPreference(senderEmail, preference, locked)
      broadcastDataUpdated(['habits'])
      return { ok: true, profile }
    }
  )

  // ---- Voice Profiles ----
  ipcMain.handle('voices:list', () => db.listVoiceProfiles())
  ipcMain.handle(
    'voices:learn',
    async (
      _,
      opts: {
        id?: string
        kind: VoiceProfileKind
        name: string
        description: string
        accountIds: string[]
        recipientFilter?: string
      }
    ) => {
      const res = await learnVoiceProfile({ ...opts, db, secrets })
      if (res.profile) broadcastDataUpdated(['settings'])
      return res
    }
  )
  ipcMain.handle('voices:save', (_, profile: VoiceProfile) => {
    db.upsertVoiceProfile({ ...profile, updatedAt: Date.now() })
    broadcastDataUpdated(['settings'])
    return { ok: true }
  })
  ipcMain.handle('voices:delete', async (event, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'Invalid voice profile ID.' }
    const profile = db.listVoiceProfiles().find((v) => v.id === id)
    if (!profile) return { ok: false, error: 'Voice profile not found.' }
    if (!(await confirmInMainProcess(event.sender, buildVoiceProfileDeletePrompt(profile)))) {
      return { ok: false, error: 'Deleting the voice profile was not confirmed.' }
    }
    db.deleteVoiceProfile(id)
    broadcastDataUpdated(['settings'])
    return { ok: true }
  })
  ipcMain.handle(
    'voices:preview-sample',
    (_, opts: { voice: VoiceProfile; scenario?: string; accountName?: string }) =>
      previewVoiceSample({ ...opts, db, secrets })
  )

  // ---- Utilities & MCP ----
  ipcMain.handle('util:copy-text', (_, text: string, notifyLabel?: string) => {
    clipboard.writeText(text)
    if (notifyLabel && Notification.isSupported()) {
      new Notification({ title: 'EveryBox', body: notifyLabel }).show()
    }
    return { ok: true }
  })
  ipcMain.handle('util:open-external', (_, url: string) => safeOpenExternal(url))
  const fileIconCache = new FileIconLruCache()
  ipcMain.handle('util:file-icon', async (_, rawExt: string): Promise<string | null> => {
    const ext = normalizeSafeFileIconExtension(rawExt)
    if (!ext) return null
    const cached = fileIconCache.get(ext)
    if (cached !== undefined) return cached
    try {
      await mkdir(ICON_PROBE_DIR, { recursive: true })
      const probePath = join(ICON_PROBE_DIR, `probe${ext}`) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own temp folder, and an extension from a fixed list
      await writeFile(probePath, '', { flag: 'a' })
      const icon = await app.getFileIcon(probePath, { size: 'normal' })
      const dataUrl = icon && !icon.isEmpty() ? icon.toDataURL() : null
      fileIconCache.set(ext, dataUrl)
      return dataUrl
    } catch {
      fileIconCache.set(ext, null)
      return null
    }
  })
  ipcMain.handle('window:open-thread', (_, threadId: string) => {
    openThreadWindow(threadId)
    return { ok: true }
  })
  ipcMain.handle('window:close-after-delete', (event, deleted?: unknown) => ({
    ok: closeThreadWindowAfterDelete({
      threadWindows,
      mainWindow,
      sender: event.sender,
      deleted,
      allowedRoles: ALLOWED_FOLDER_ROLES
    })
  }))
  // The page shows the agent configuration with placeholders; the real paths (which name the
  // Windows user and the install folder) only go to the clipboard, from here.
  const mcpConfigJson = (serverPath: string, dataDir: string): string =>
    JSON.stringify({ mcpServers: { everybox: { command: 'node', args: [serverPath], env: { EVERYBOX_DATA_DIR: dataDir } } } }, null, 2)
  ipcMain.handle('mcp:get-config', () => mcpConfigJson('<EveryBox app folder>\\mcp-server.js', '<EveryBox data folder>'))
  ipcMain.handle('mcp:copy-config', () => {
    clipboard.writeText(mcpConfigJson(join(__dirname, 'mcp-server.js'), app.getPath('userData')))
    return { ok: true }
  })

  // ---- App Version & Updates ----
  ipcMain.handle('app:getVersion', () => app.getVersion())
  ipcMain.handle('app:getVersionInfo', async () => resolveRunningBuildIdentity(await getUpdaterOptions()))
  ipcMain.handle('app:checkForUpdates', (_, opts?: AppUpdateCheckOptions) => runAppUpdateCheck(opts))
  ipcMain.handle('app:applyUpdate', async (_, opts?: AppUpdateApplyOptions) => {
    const channel = resolveRequestedUpdateChannel(opts?.channel)
    return applyAppUpdate(
      {
        ...(await getUpdaterOptions()),
        channel,
        onProgress: (progress: UpdateProgressEvent) => {
          broadcastToRendererWindows('app:update-progress', progress)
        }
      },
      {
        openExternal: async (url: string) => {
          await safeOpenExternal(url)
        },
        relaunchAndExit: () => {
          setTimeout(() => {
            stallLogger?.stop()
            dataUpdateBroadcaster.stop()
            companionBridge?.stop()
            triageWorker?.stop()
            syncManager?.stop()
            wipeIconProbeDirSync()
            try {
              db?.close()
            } catch {
              // Best-effort DB close before relaunch
            }
            app.releaseSingleInstanceLock()
            app.relaunch()
            app.exit(0)
          }, 350)
        },
        quitApp: () => {
          setTimeout(() => {
            stallLogger?.stop()
            dataUpdateBroadcaster.stop()
            companionBridge?.stop()
            triageWorker?.stop()
            syncManager?.stop()
            wipeIconProbeDirSync()
            app.quit()
          }, 350)
        }
      }
    )
  })

  // Desktop Companion Bridge (Mobile Pairing)
  ipcMain.handle('companion:status', () => companionBridge.getStatus())
  // Turning the bridge on opens a port to the network that serves mail to a paired phone, so the
  // question is asked outside the page. Making a pairing code turns it on too.
  const confirmBridgeOn = async (sender: Electron.WebContents): Promise<boolean> =>
    companionBridge.isEnabled() ||
    confirmInMainProcess(sender, {
      message: 'Let a phone on your network read and send mail through this computer?',
      detail:
        'The Mobile Companion Bridge listens on your network so a paired EveryBox phone app can read, send and delete mail. Everything it sends is encrypted with a key that only the phone you pair holds. Turn it on only on a network you use yourself, such as your home Wi-Fi or a VPN.',
      confirmLabel: 'Turn on'
    })
  ipcMain.handle('companion:set-enabled', async (event, enabled: boolean) =>
    enabled && !(await confirmBridgeOn(event.sender)) ? companionBridge.getStatus() : companionBridge.setEnabled(Boolean(enabled))
  )
  ipcMain.handle('companion:generate-code', async (event) => {
    if (!(await confirmBridgeOn(event.sender))) throw new Error('The Mobile Companion Bridge was not turned on.')
    return companionBridge.generatePairingCode()
  })
  ipcMain.handle('companion:revoke-tokens', () => companionBridge.revokeTokens())
  ipcMain.handle('companion:revoke-device', (_, deviceId: string) => companionBridge.revokeDevice(deviceId))
}

// Keep the renderer responsive to background sync updates when minimized or occluded on Windows.
// The renderer has no idle animations or rAF loops, so idle background CPU stays near zero.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

if (process.platform === 'win32') {
  app.setAppUserModelId('app.everybox.desktop')
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  wipeIconProbeDirSync()
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    } else if (startupNoticeWindow && !startupNoticeWindow.isDestroyed()) {
      startupNoticeWindow.show()
      startupNoticeWindow.focus()
    } else if (startupFinished) {
      createWindow()
    }
  })

  app.on('web-contents-created', (_, contents) => {
    contents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })
    contents.on('will-navigate', (event, url) => {
      if (!isTrustedNavigationUrl(url)) {
        event.preventDefault()
        void safeOpenExternal(url)
      }
    })
  })

  app.on('will-quit', () => {
    stallLogger?.stop()
    dataUpdateBroadcaster.stop()
    companionBridge?.stop()
    triageWorker?.stop()
    syncManager?.stop()
    wipeIconProbeDirSync()
    try {
      db?.close()
    } catch {
      // Best-effort DB close on quit
    }
  })

  app.whenReady().then(async () => {
  wipeIconProbeDirSync()
  // Only clean session attachment cache and orphaned helper temp dirs in the primary instance
  // (never in a second-instance launch that exits immediately). Use a 1-hour minAgeMs on helper
  // temp dirs so live AI CLI / vision / Outlook scripts from concurrent work are never touched.
  void rm(ATTACHMENT_CACHE_DIR, { recursive: true, force: true }).catch(() => undefined)
  void sweepOrphanedTempDirs(undefined, { minAgeMs: 60 * 60_000 }).catch(() => undefined)
  // Deny browser permissions (camera, mic, geolocation, USB, etc.) by default
  session.defaultSession.setPermissionRequestHandler((_, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  // Enforce Content-Security-Policy on renderer responses
  const cspHeader = app.isPackaged
    ? "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    : "default-src 'self' http://localhost:* http://127.0.0.1:*; script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:* http://127.0.0.1:*; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; connect-src 'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'"

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders || {}) }
    headers['Content-Security-Policy'] = [cspHeader]
    callback({ responseHeaders: headers })
  })

  // The page only ever needs files from its own folder. Email content must not be able
  // to pull a local file or a network share (file://server/share/...) in as an image,
  // font or stylesheet, however the reference is written.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: details.url.startsWith('file:') && !isAppRendererFile(details.url, RENDERER_DIR) })
  })

  // Record which commit this process is running before anything else can move the checkout
  void captureBootIdentity()

  const userData = app.getPath('userData')
  stallLogger = new StallDiagnosticsLogger({ logDir: userData })
  stallLogger.start()
  await updateMailDatabaseLayout(userData)
  db = new GlassmailDB(userData)
  setBackgroundCloudCallStore(db)
  setInteractiveCloudCallStore(db)
  secrets = new SecretStore(userData)
  // Migrate any legacy plaintext Google OAuth Client Secret out of SQLite into DPAPI SecretStore
  const initialSettings = db.getSettings()
  configureRegion(initialSettings, app.getSystemLocale())
  if (initialSettings.googleOAuthClientSecret?.trim()) {
    secrets.set(GOOGLE_OAUTH_SECRET_KEY, initialSettings.googleOAuthClientSecret.trim())
    const { googleOAuthClientSecret: _legacy, ...cleaned } = initialSettings
    db.saveSettings(cleaned)
  }
  syncManager = new SyncManager(db, secrets, broadcastDataUpdated)
  syncManager.setOnSyncProgress((progress) => broadcastToRendererWindows('accounts:sync-progress', progress))
  calendarManager = new CalendarManager(db, secrets)
  calendarManager.setMailSender((payload) => syncManager.sendEmail(payload))
  triageWorker = new TriageWorker(db, secrets, () => broadcastDataUpdated(['threads']))
  companionBridge = new CompanionBridge(
    db,
    secrets,
    syncManager,
    () => broadcastDataUpdated(['threads', 'counts', 'accounts', 'folders']),
    calendarManager
  )
  companionBridge.setPairingConfirmation(async ({ deviceName, code, signal }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
    return confirmInMainProcess(null, {
      message: `Pair this phone?  ${code}`,
      detail: `“${deviceName}” wants to read, send and delete mail through this computer.\n\nPair it only if EveryBox on your phone shows the same code: ${code}. If your phone shows another code or none, choose Cancel.`,
      confirmLabel: 'Codes match, pair',
      signal
    })
  })
  syncManager.setOnThreadsSynced((threadIds) => triageWorker.enqueueThreads(threadIds))

  setOllamaCloudRefusedHandler(() => {
    void askAboutSavedOllamaCloudModel(db, (opts) => confirmInMainProcess(null, opts)).then((yes) => {
      if (!yes) return
      broadcastDataUpdated(['settings'])
      triageWorker.enqueueRecentInbox(40)
    })
  })

  registerIpc()
  createWindow()
  startupFinished = true
  // Closed only after the main window exists, so the app never has zero windows in between
  if (startupNoticeWindow && !startupNoticeWindow.isDestroyed()) startupNoticeWindow.destroy()
  startupNoticeWindow = null
  companionBridge.startIfEnabled()

  // Defer contacts backfill until after first paint so startup window creation is never blocked
  setTimeout(() => {
    try {
      if (stallLogger) {
        stallLogger.trackOperation('db:contacts-backfill', () => db.backfillContactsFromMessages())
      } else {
        db.backfillContactsFromMessages()
      }
      db.forgetMissingThreads()
    } catch (err) {
      console.warn('[EveryBox contacts backfill]', err)
    }
  }, 2_000)

  // Now and then a step waits on the disk for a second, so this runs while nobody is at the computer
  const tidyTimer = setInterval(() => {
    if (powerMonitor.getSystemIdleTime() >= 120) tidySearchIndex(() => powerMonitor.getSystemIdleTime() >= 120)
  }, 10 * 60_000)
  tidyTimer.unref?.()

  // Periodically prune cached attachments by age and total size during multi-day sessions
  const attachmentPruneTimer = setInterval(() => {
    void pruneAttachmentCache().catch(() => undefined)
  }, ATTACHMENT_CACHE_PRUNE_INTERVAL_MS)
  attachmentPruneTimer.unref?.()

  // One-time non-blocking first-launch scan for running local AI runtimes (strict timeout)
  const postBootSettings = db.getSettings()
  if (!postBootSettings.aiAutoDetectDone && isAIUnconfigured(postBootSettings.ai)) {
    void (async () => {
      try {
        const timeoutMs = 4000
        const status = await Promise.race([
          detectLocalAI(postBootSettings.ai, secrets),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
        ])
        const latest = db.getSettings()
        if (!isAIUnconfigured(latest.ai)) {
          if (!latest.aiAutoDetectDone) {
            db.saveSettings({ ...latest, aiAutoDetectDone: true })
          }
          return
        }
        const picked = status ? selectFirstRunningLocalAI(status, latest.ai) : null
        const use = picked && mainWindow ? await confirmLocalAi(picked, (opts) => confirmInMainProcess(mainWindow!.webContents, opts)) : false
        // Settings may have changed while the question was open
        const current = db.getSettings()
        if (picked && use && isAIUnconfigured(current.ai)) {
          db.saveSettings({ ...current, aiAutoDetectDone: true, ai: { ...current.ai, ...picked.ai } })
          broadcastDataUpdated(['settings'])
        } else {
          db.saveSettings({ ...current, aiAutoDetectDone: true })
        }
      } catch {
        // Non-fatal: startup continues cleanly without AI configured
      }
    })()
  }
  // Resume any account deletion interrupted by a crash before background sync touches those accounts
  const pendingAccountDeletions = db.listPendingAccountDeletions()
  for (const pending of pendingAccountDeletions) {
    syncManager.markAccountDeleting(pending.accountId)
  }
  if (pendingAccountDeletions.length > 0) {
    void (async () => {
      for (const pending of pendingAccountDeletions) {
        try {
          secrets.delete(`google_tokens:${pending.accountId}`)
          secrets.delete(microsoftSecretKey(pending.accountId))
          secrets.delete(`imap_pass:${pending.accountId}`)
          secrets.delete(`smtp_pass:${pending.accountId}`)
          secrets.delete(`caldav_pass:${pending.accountId}`)
          await db.deleteAccountChunked(pending.accountId)
          tidySearchIndex(() => true)
          broadcastDataUpdated(['accounts', 'folders', 'threads', 'counts', 'calendar'])
        } catch (err) {
          console.warn('[EveryBox db] failed to resume pending account deletion:', pending.accountId, err)
        } finally {
          syncManager.clearAccountDeleting(pending.accountId)
        }
      }
    })()
  }
  syncManager.startBackgroundLoop()
  let wakeResumeTimer: NodeJS.Timeout | null = null
  // Pause background sync timers and IMAP IDLE watchers cleanly before sleep/hibernation
  powerMonitor.on('suspend', () => {
    stallLogger?.pause()
    if (wakeResumeTimer) {
      clearTimeout(wakeResumeTimer)
      wakeResumeTimer = null
    }
    syncManager.suspendForSleep()
  })
  // Recover cleanly after waking from sleep/hibernation (short delay for Wi-Fi to reconnect)
  powerMonitor.on('resume', () => {
    stallLogger?.resume()
    if (wakeResumeTimer) {
      clearTimeout(wakeResumeTimer)
    }
    wakeResumeTimer = setTimeout(() => {
      wakeResumeTimer = null
      companionBridge.ensureHealthy()
      void syncManager.resumeFromSleep()
      const endCalSync = stallLogger?.beginOperation('calendar:sync-resume')
      void calendarManager
        .syncAllCalendars()
        .then((res) => {
          if (shouldBroadcastCalendarSync(res)) broadcastDataUpdated(['calendar', 'accounts'])
        })
        .finally(() => endCalSync?.())
    }, 2_500)
  })
  // Triage recent inbox & sent threads shortly after startup
  setTimeout(() => {
    trackOperation('ai:triage-inbox', () => triageWorker.enqueueRecentInbox(40))
  }, 4_000)
  // Sync calendars on startup and every 5 minutes so primary-calendar updates appear automatically
  const runCalendarSync = (tag: string): void => {
    const endOp = stallLogger?.beginOperation(tag)
    void calendarManager
      .syncAllCalendars()
      .then((res) => {
        if (shouldBroadcastCalendarSync(res)) broadcastDataUpdated(['calendar', 'accounts'])
      })
      .finally(() => endOp?.())
  }
  setTimeout(() => {
    runCalendarSync('calendar:sync-startup')
  }, 1500)
  setInterval(() => {
    runCalendarSync('calendar:sync-periodic')
  }, 5 * 60_000)

  // Check due reminders every 20 seconds (Windows native notifications + auto-cancel on reply)
  setInterval(() => {
    trackOperation('reminders', () => checkDueReminders(db, () => mainWindow, () => broadcastDataUpdated(['reminders'])))
  }, 20_000)

  // Run Autopilot rules & optional background pre-drafts on startup and every 3 minutes
  const autopilotPass = (): void => {
    void trackOperation('ai:autopilot', () =>
      runAutopilotPass(db, secrets, () => broadcastDataUpdated(['threads', 'counts', 'habits']), syncManager)
    )
  }
  setTimeout(autopilotPass, 10_000)
  setInterval(autopilotPass, 3 * 60_000)

  // Quiet startup update check and periodic background check (every 45 minutes)
  setTimeout(() => {
    void runAppUpdateCheck({ force: true }).catch(() => undefined)
  }, UPDATE_STARTUP_DELAY_MS)
  setInterval(() => {
    void runAppUpdateCheck({ force: true }).catch(() => undefined)
  }, UPDATE_CHECK_INTERVAL_MS)

  // A git checkout can be pulled or switched underneath the running app. Watch the checkout's
  // HEAD (a cheap local read) and re-check as soon as it moves, so "Update available" appears
  // within a minute instead of waiting for the next 45-minute check.
  if (!app.isPackaged) {
    let lastSeenHead: string | undefined
    setInterval(() => {
      void (async () => {
        const boot = await captureBootIdentity()
        if (!boot?.isGitCheckout || !boot.runningSha) return
        const head = await readCheckoutHeadSha(app.getAppPath())
        if (!head || head === (lastSeenHead ?? boot.runningSha)) return
        lastSeenHead = head
        await runAppUpdateCheck({ force: true })
      })().catch(() => undefined)
    }, CHECKOUT_HEAD_POLL_MS)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
  })
}

app.on('window-all-closed', () => {
  stallLogger?.stop()
  dataUpdateBroadcaster.stop()
  companionBridge?.stop()
  triageWorker?.stop()
  syncManager?.stop()
  if (gotSingleInstanceLock) wipeIconProbeDirSync()
  if (process.platform !== 'darwin') app.quit()
})
