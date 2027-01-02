export type AccountProvider = 'gmail' | 'imap' | 'microsoft' | 'outlook-local' | 'companion'

export type ThemeId = 'light' | 'paper' | 'dark' | 'black' | 'graphite'

export type UIThemeId = 'everybox' | 'outlook-classic' | 'gmail'

export type ListDensity = 'compact' | 'comfortable' | 'expanded'

export type ReaderWidth = 'narrow' | 'comfortable' | 'wide'

export type AccountRowStyle = 'gradient' | 'bar' | 'dot'

export type OutlookFocusedMode = 'all' | 'focused-only' | 'other-to-updates'

export type BuiltinAccountIconId =
  | 'none'
  | 'home'
  | 'briefcase'
  | 'building'
  | 'flame'
  | 'rocket'
  | 'globe'
  | 'shield'
  | 'star'
  | 'heart'
  | 'code'
  | 'user'
  | 'sparkles'

export type AccountIconId = BuiltinAccountIconId | `data:image/${string}`

export type AccountSwitchBehavior = 'home' | 'last-email' | 'first-email'

export type UpdateChannel = 'stable' | 'main'

export type UpdateApplyMode = 'installer' | 'git-rebuild' | 'external'

export type UpdateProgressStage =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'pulling'
  | 'building'
  | 'restarting'
  | 'error'

export type ShortcutActionId =
  | 'delete'
  | 'permanentDelete'
  | 'archive'
  | 'compose'
  | 'send'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'star'
  | 'toggleRead'
  | 'snooze'
  | 'nextThread'
  | 'prevThread'
  | 'search'
  | 'commandPalette'
  | 'settings'
  | 'undo'
  | 'inboxHome'

export type MailboxId =
  | 'inbox'
  | 'starred'
  | 'snoozed'
  | 'waiting'
  | 'drafts'
  | 'sent'
  | 'subscriptions'
  | 'scheduled'
  | 'archive'
  | 'junk'
  | 'trash'

export type InboxCategory = 'all' | 'people' | 'updates'

export type ActiveView = 'mail' | 'calendar' | 'assistant' | 'triage' | 'subscriptions' | 'autopilot'

export type AIProviderType =
  | 'unconfigured'
  | 'local-openai'
  | 'ollama'
  | 'lmstudio'
  | 'claude-cli'
  | 'codex-cli'
  | 'antigravity-cli'
  | 'anthropic'
  | 'gemini'
  | 'openai'
  | 'grok'

export type BackgroundAIProviderType = Exclude<AIProviderType, 'unconfigured' | 'codex-cli' | 'antigravity-cli'>

export type SyncErrorKind = 'auth' | 'network' | 'rate_limit' | 'other'

export type DataUpdateTopic =
  | 'threads'
  | 'counts'
  | 'accounts'
  | 'folders'
  | 'calendar'
  | 'habits'
  | 'reminders'
  | 'settings'

export interface DataUpdatedPayload {
  topics: DataUpdateTopic[]
}

export interface ThreadStateFingerprint {
  threadId: string
  fingerprint: string
  contentRevision: number
  isRead: boolean
  isStarred: boolean
  folderRole: Folder['role']
  folderName?: string
  messageCount: number
  lastMessageAt: number
}

export interface MailMutationResult {
  ok: boolean
  error?: string
  threadIds?: string[]
  isRead?: boolean
  isStarred?: boolean
  folderRole?: Folder['role']
  folderName?: string | null
  undo?: boolean
}

export interface SyncAllAccountResult {
  accountId: string
  email: string
  ok: boolean
  synced: number
  skipped?: boolean
  error?: string
  errorKind?: SyncErrorKind
}

export interface SyncAllResult {
  ok: boolean
  accounts: SyncAllAccountResult[]
}

export interface AccountSyncProgress {
  accountId: string
  email: string
  name: string
  stage: 'connecting' | 'downloading'
  messagesArrived: number
  done?: boolean
}

export interface DiscoveredMailServers {
  imapHost?: string
  imapPort?: number
  imapSecure?: boolean
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
}

export type MailDiscoveryResult =
  | { kind: 'google'; domain: string; servers?: DiscoveredMailServers }
  | { kind: 'microsoft'; domain: string; servers?: DiscoveredMailServers }
  | { kind: 'imap'; domain: string; servers: DiscoveredMailServers }
  | { kind: 'manual'; domain: string }

export interface EditAccountInput {
  accountId: string
  name: string
  password?: string
  imapHost?: string
  imapPort?: number
  imapSecure?: boolean
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  smtpSeparateAuth?: boolean
  smtpUsername?: string
  smtpPassword?: string
  caldavUrl?: string
  caldavUsername?: string
  caldavPassword?: string
  icsFeedUrl?: string
  outlookFocusedMode?: OutlookFocusedMode
  allowOutgoingOrCalendarFailure?: boolean
}

export type AccountCheckStatus = 'ok' | 'warning' | 'error' | 'local'

export interface AccountCheckResult {
  part: 'incoming' | 'outgoing' | 'calendar'
  status: AccountCheckStatus
  summary: string
  calendars?: string[]
}

export interface AddImapAccountResult {
  ok: boolean
  accountId?: string
  error?: string
  /** Mail arrives, but sending failed */
  sendError?: string
  /** Mail arrives, but calendar check failed */
  calendarError?: string
  /** Short plain-English results for incoming, outgoing, and calendar checks */
  checks?: AccountCheckResult[]
}

export interface EditAccountResult {
  ok: boolean
  error?: string
  failedPart?: 'incoming' | 'outgoing' | 'calendar' | 'confirmation' | 'other'
  canSaveAnyway?: boolean
  saveAnywayWarning?: string
  /** Short plain-English results for the checks that ran */
  checks?: AccountCheckResult[]
}

export interface Account {
  id: string
  provider: AccountProvider
  name: string
  email: string
  color: string
  icon?: AccountIconId
  signatureHtml: string
  isEnabled: boolean
  isDemo?: boolean
  // IMAP/SMTP config (passwords stored encrypted in OS keystore / safeStorage)
  imapHost?: string
  imapPort?: number
  imapSecure?: boolean
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  smtpSeparateAuth?: boolean
  smtpUsername?: string
  /** True when a separate sending password is stored in SecretStore (never the password itself). */
  hasSmtpPassword?: boolean
  // Calendar config for IMAP (optional CalDAV or read-only ICS feed)
  caldavUrl?: string
  caldavUsername?: string
  /** True when a separate calendar password is stored in SecretStore (never the password itself). */
  hasCaldavPassword?: boolean
  icsFeedUrl?: string
  /** Optional opted-in Google Calendar IDs (in addition to primary) */
  googleCalendarIds?: string[]
  outlookFocusedMode?: OutlookFocusedMode
  calendarEnabled: boolean
  lastSyncAt?: number
  syncStatus: 'idle' | 'syncing' | 'error'
  syncError?: string
  syncErrorKind?: SyncErrorKind
  calendarSyncError?: string
  lastCalendarSyncAt?: number
  syncBackoffUntil?: number
  syncConsecutiveErrors?: number
  gmailHistoryId?: string
  unreadCount?: number
  totalCount?: number
}

export interface Workspace {
  id: string
  name: string
  accountIds: string[] // empty = all accounts
  color: string
  shortcutIndex?: number // Ctrl+1..9
}

export interface Folder {
  id: string
  accountId: string
  remoteId: string
  name: string
  path: string
  role: 'inbox' | 'sent' | 'drafts' | 'archive' | 'junk' | 'trash' | 'custom'
  unreadCount: number
  totalCount: number
  parentPath?: string | null
  delimiter?: string
  color?: string | null
  icon?: string | null
  isPinned?: boolean
  isHidden?: boolean
  muteBadge?: boolean
  sortOrder?: number
  isSelectable?: boolean
  syncEnabled?: boolean
}

export type FolderDeleteStrategy = 'remove-label' | 'move-messages' | 'delete-messages'

export interface FolderCreateInput {
  accountId: string
  name: string
  parentPath?: string | null
  color?: string | null
  icon?: string | null
}

export interface FolderRenameInput {
  folderId: string
  newName: string
}

export interface FolderMoveInput {
  folderId: string
  targetParentFolderId: string | null
}

export interface FolderDeleteInput {
  folderId: string
  strategy?: FolderDeleteStrategy
  moveMessagesToRole?: 'archive' | 'inbox' | 'trash'
  deleteChildren?: boolean
}

export interface FolderDeletePreview {
  folderId: string
  folderName: string
  provider: AccountProvider
  messageCount: number
  childCount: number
  affectedRuleNames: string[]
  defaultStrategy: FolderDeleteStrategy
}

export interface FolderPrefsInput {
  folderId: string
  color?: string | null
  icon?: string | null
  isPinned?: boolean
  isHidden?: boolean
  muteBadge?: boolean
  sortOrder?: number
  syncEnabled?: boolean
}

export interface FolderMutationResult {
  ok: boolean
  folder?: Folder
  disabledRuleNames?: string[]
  error?: string
}

export interface FolderCrudIpcAPI {
  createFolder: (input: FolderCreateInput) => Promise<FolderMutationResult>
  renameFolder: (input: FolderRenameInput) => Promise<FolderMutationResult>
  moveFolder: (input: FolderMoveInput) => Promise<FolderMutationResult>
  reorderFolders: (accountId: string, orderedFolderIds: string[]) => Promise<{ ok: boolean }>
  deleteFolder: (input: FolderDeleteInput) => Promise<FolderMutationResult>
  getFolderDeletePreview: (folderId: string) => Promise<FolderDeletePreview | null>
  updateFolderPrefs: (input: FolderPrefsInput) => Promise<FolderMutationResult>
}

export interface Attachment {
  id: string
  messageId: string
  filename: string
  mimeType: string
  size: number
  contentId?: string
  isInline: boolean
  localPath?: string
  remoteAttachmentId?: string
}

export interface CalendarInvite {
  uid: string
  summary: string
  description?: string
  descriptionHtml?: string
  location?: string
  meetingUrl?: string
  startIso: string
  endIso: string
  allDay?: boolean
  organizerEmail?: string
  organizerName?: string
  attendees?: { name?: string; email: string; status?: string; organizer?: boolean; optional?: boolean }[]
  attachments?: { title: string; fileUrl: string; mimeType?: string }[]
  method?: string
  status?: 'NEEDS-ACTION' | 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' | 'CANCELLED'
  calendarEventId?: string
  /** Set when the email's meeting link, time or organizer differs from the matched calendar event's. */
  calendarMismatch?: boolean
  /** An update from the organizer that no longer lists this user: treated as a cancellation for them. */
  removedFromMeeting?: boolean
  /** The receiving mail server found that the From domain did not send this invite */
  senderRefused?: boolean
  /** The user already took this meeting off their calendar from the invite card. */
  removedFromCalendar?: boolean
  rawIcs: string
}

export interface EmailAddress {
  name: string
  email: string
}

export interface ContactSuggestion {
  email: string
  name: string
  sentCount: number
  receivedCount: number
  lastContactedAt: number
}

export interface Message {
  id: string
  accountId: string
  threadId: string
  remoteId: string
  messageIdHeader?: string
  from: EmailAddress
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  date: number // unix ms
  isRead: boolean
  isStarred: boolean
  isDraft: boolean
  isSent: boolean
  folderRole: Folder['role']
  folderName?: string
  labels: string[]
  category: 'people' | 'updates'
  hasAttachments: boolean
  attachments: Attachment[]
  signInCode?: string
  trackersBlocked: number
  scamWarning?: string
  unsubscribeUrl?: string
  unsubscribeMailto?: string
  calendarInvite?: CalendarInvite
  /**
   * Whether the account's mail server vouched for the From domain; undefined when nobody checked. Decided when
   * the message is synced (`judgeSender` in sender-verification.ts, whose `mayActForSender` reads it).
   */
  senderVerified?: boolean
}

export interface ThreadSummary {
  id: string
  accountId: string
  accountColor: string
  accountIcon?: AccountIconId
  accountEmail: string
  subject: string
  snippet: string
  participants: EmailAddress[]
  lastMessageAt: number
  messageCount: number
  isRead: boolean
  isStarred: boolean
  hasAttachments: boolean
  category: 'people' | 'updates'
  folderRole: Folder['role']
  folderName?: string
  labels: string[]
  signInCode?: string
  snoozedUntil?: number
  waitingSince?: number
  trackersBlocked: number
  scamWarning?: string
  unsubscribeUrl?: string
  latestFrom: EmailAddress
  latestExternalFrom?: EmailAddress
  hasDraft?: boolean
}

/** A conversation deleted from its own window, with the folder Undo puts it back in */
export interface DeletedThreadFolder {
  id: string
  folderRole: Folder['role']
  folderName?: string
}

export interface ThreadDetail extends ThreadSummary {
  messages: Message[]
}

export interface CalendarEvent {
  id: string
  accountId: string
  accountColor: string
  accountIcon?: AccountIconId
  accountEmail: string
  calendarId: string
  calendarName: string
  remoteId: string
  title: string
  description?: string
  descriptionHtml?: string
  location?: string
  meetingUrl?: string
  htmlLink?: string
  organizer?: { name?: string; email: string }
  startAt: number // unix ms
  endAt: number // unix ms
  allDay: boolean
  attendees: { name?: string; email: string; status?: string; organizer?: boolean; optional?: boolean }[]
  attachments?: { title: string; fileUrl: string; mimeType?: string }[]
  status: 'confirmed' | 'tentative' | 'cancelled'
  source: 'google' | 'microsoft' | 'caldav' | 'ics' | 'local'
  readOnly: boolean
  caldavObjectUrl?: string
  caldavEtag?: string
}

export interface CalendarSyncError {
  accountId: string
  accountName: string
  source: 'google' | 'microsoft' | 'caldav' | 'ics' | 'outlook-local'
  error: string
}

export interface CalendarSyncResult {
  synced: number
  errors: CalendarSyncError[]
  error?: string
  /** True when calendar events were updated/removed or an account's calendar sync error state changed. */
  changed?: boolean
}

export interface ScheduledEmail {
  id: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  replyToThreadId?: string
  replyToMessageId?: string
  attachments?: ComposerAttachment[]
  sendAt: number
  status: 'pending' | 'sent' | 'cancelled' | 'failed'
  attempts?: number
  nextRetryAt?: number
  error?: string
}

export type RemoteMutationAction =
  | 'archive'
  | 'trash'
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'move'
  | 'delete'

export type RemoteMutationErrorKind = 'transient' | 'rate_limit' | 'auth' | 'not_found' | 'permanent'

export type RemoteMutationStatus = 'pending' | 'executing' | 'failed'

export interface RemoteMutationOutboxItem {
  id: string
  accountId: string
  threadId: string
  action: RemoteMutationAction
  targetRole?: Folder['role']
  targetFolderName?: string
  snapshotJson?: string
  status: RemoteMutationStatus
  attempts: number
  nextRetryAt: number
  lastError?: string
  errorKind?: RemoteMutationErrorKind
  createdAt: number
  updatedAt: number
}

export interface ComposerAutosave {
  draftKey: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  attachments: ComposerAttachment[]
  quotedMessageJson?: string
  updatedAt: number
}

export interface Snippet {
  id: string
  title: string
  shortcut: string
  body: string
}

export type DecisionProvider =
  | 'auto'
  | 'jev'
  | 'gemini-decisions'
  | 'openai-decisions'
  | 'openrouter-jev'
  | 'local-fast'
  | 'off'

export interface DecisionAISettings {
  enabled: boolean
  provider: DecisionProvider
  model?: string
  apiKeyConfigured?: boolean
  autoDraftMinConfidence?: number // 0..1
}

export interface AISettings {
  provider: AIProviderType
  backgroundProvider?: BackgroundAIProviderType
  localOpenAiUrl?: string
  localOpenAiModel?: string
  ollamaUrl: string
  ollamaModel: string
  /** The Ollama cloud model the person agreed to send mail to; set only by the main process. */
  ollamaCloudApproved?: string
  lmStudioUrl: string
  lmStudioModel: string
  claudeCliModel?: string
  codexCliModel?: string
  antigravityCliModel?: string
  anthropicModel: string
  geminiModel: string
  openaiModel: string
  grokModel?: string
  responseLanguage: 'auto' | string
  decision?: DecisionAISettings
}

export interface DiscoveredModel {
  id: string
  label?: string
  sizeBytes?: number
  parameterSize?: string
  /** Runs on the maker's cloud service although a local server lists it (Ollama cloud models). */
  isCloud?: boolean
}

export interface LocalAIStatus {
  gpuName: string | null
  localServerRunning: boolean
  localServerName: string | null
  localServerUrlUsed: string
  localServerModels: DiscoveredModel[]
  ollamaInstalled: boolean
  ollamaRunning: boolean
  ollamaUrlUsed: string
  ollamaModels: DiscoveredModel[]
  lmStudioInstalled: boolean
  lmStudioRunning: boolean
  lmStudioUrlUsed: string
  lmStudioModels: DiscoveredModel[]
  claudeCliAvailable: boolean
  claudeCliTierVersions: {
    sonnet: string | null
    haiku: string | null
    opus: string | null
  }
  codexCliAvailable: boolean
  codexCliModels: DiscoveredModel[]
  antigravityCliAvailable: boolean
  antigravityCliModels: DiscoveredModel[]
  apiKeysConfigured: {
    anthropic: boolean
    gemini: boolean
    openai: boolean
    grok: boolean
    jev?: boolean
    openrouter?: boolean
  }
  cloudModels: {
    anthropic: DiscoveredModel[]
    gemini: DiscoveredModel[]
    openai: DiscoveredModel[]
    grok: DiscoveredModel[]
  }
}

export interface PrivacySettings {
  blockRemoteImages: boolean
  stripTrackingPixels: boolean
  trustedImageSenders: string[] // domains or personal emails
}

export interface MCPSettings {
  enabled: boolean
  hiddenAccountIds: string[]
  hiddenFolders: string[]
  hiddenSenders: string[]
}

export interface AutopilotSettings {
  autoPreDraftPeople: boolean
  preDraftDisabledAccountIds?: string[]
  preDraftAlwaysSenders?: string[] // VIP email addresses or @domains to always auto-draft first
  preDraftExcludedSenders?: string[] // email addresses or @domains to skip
  waitingDismissedThreadIds?: string[] // threads manually dismissed from "Waiting on you"
  autoClean2FAHours: number | null // null = off, e.g. 12 or 24
}

export interface WaitingOnYouItem {
  thread: ThreadSummary
  reason: string
  aiVerified?: boolean
}

export interface Reminder {
  id: string
  accountId?: string
  threadId?: string
  threadSubject?: string
  threadSender?: string
  title: string
  note?: string
  dueAt: number
  onlyIfNoReply?: boolean
  completedAt?: number | null
  notifiedAt?: number | null
  createdAt: number
}

export interface CreateReminderPayload {
  accountId?: string
  threadId?: string
  threadSubject?: string
  threadSender?: string
  title: string
  note?: string
  dueAt: number
  onlyIfNoReply?: boolean
}

export interface ThreadPreDraft {
  threadId: string
  accountId: string
  subject: string
  body: string
  providerLabel: string
  usedCloudFailover?: boolean
  createdAt: number
  messageId?: string
  /** The answered message as its sender wrote it, to find it again after a move stored it under another id */
  answers?: { messageIdHeader: string; fromEmail: string }
  status?: 'ready' | 'dismissed' | 'promoted'
  source?: 'auto' | 'manual'
}

export interface AutopilotCondition {
  fromContains?: string
  subjectContains?: string
  bodyContains?: string
  category?: 'people' | 'updates'
  bundle?: ThreadAIBundle
  hasSignInCode?: boolean
  olderThanHours?: number
  aiPrompt?: string
}

export interface AutopilotAction {
  type: 'archive' | 'trash' | 'markRead' | 'star' | 'moveToFolder' | 'notify' | 'preDraft'
  folderName?: string
}

export interface AutopilotRule {
  id: string
  name: string
  prompt: string
  enabled: boolean
  conditions: AutopilotCondition
  actions: AutopilotAction[]
  runCount: number
  lastRunAt?: number | null
  createdAt: number
  source?: 'manual' | 'learned'
}

export interface AutopilotRulePreviewMatch {
  threadId: string
  subject: string
  fromName: string
  fromEmail: string
  lastMessageAt: number
  actions: AutopilotAction[]
}

export interface AutopilotRulePreviewResult {
  scannedCount: number
  matchedCount: number
  matches: AutopilotRulePreviewMatch[]
  skippedBySafetyCount: number
  error?: string
}

export type AutopilotUndoAction = 'restoreInbox' | 'markUnread' | 'unstar'

export interface AutopilotLogEntry {
  id: string
  ruleId?: string
  ruleName: string
  threadId?: string
  threadSubject?: string
  actionSummary: string
  actionType?: string
  undoAction?: AutopilotUndoAction | null
  undoActions?: AutopilotUndoAction[] | null
  undoneAt?: number | null
  createdAt: number
}

export type VoiceProfileKind = 'personal' | 'business' | 'customer' | 'colleague' | 'executive' | 'custom'

export interface VoiceProfile {
  id: string
  kind: VoiceProfileKind
  name: string
  description: string
  accountIds: string[] // empty = learn from all accounts
  styleSummary: string // AI-learned (and user-editable) style guide
  greetingStyle?: string
  signOffStyle?: string
  sampleCount: number
  isDefault?: boolean
  lastLearnedAt?: number
  updatedAt: number
}

/** 'system' follows the operating system's region; 'us' keeps US English dates in the calendar, Today and the assistant */
export type DateFormatSetting = 'system' | 'us'
export type FirstDaySetting = 'system' | 'sunday' | 'monday' | 'saturday'

export interface WorkingHours {
  /** 0 (Sunday) to 6 (Saturday) */
  days: number[]
  /** Minutes after midnight */
  startMinute: number
  endMinute: number
}

export interface AppSettings {
  theme: ThemeId
  uiTheme?: UIThemeId
  listDensity?: ListDensity
  matchSystemTheme: boolean
  lightTheme: ThemeId
  darkTheme: ThemeId
  readerWidth?: ReaderWidth
  accountRowStyle?: AccountRowStyle
  showDateGroups?: boolean
  smartIntentBar?: boolean
  accountSwitchBehavior?: AccountSwitchBehavior
  accountOrder?: string[]
  signatureEnabledByAccount?: Record<string, boolean>
  shortcuts?: Partial<Record<ShortcutActionId, string>>
  defaultReplyAll: boolean
  defaultSendingAccountId?: string
  undoSendSeconds: number
  /** How often Gmail accounts are asked for new mail. IMAP accounts are told by the server instead. */
  gmailCheckSeconds: number
  ai: AISettings
  privacy: PrivacySettings
  mcp: MCPSettings
  autopilot?: AutopilotSettings
  googleOAuthClientId?: string
  googleOAuthClientSecret?: string
  hasGoogleOAuthClientSecret?: boolean
  /** Set by the main process: this build can sign in with Google without the person's own credentials */
  hasBuiltInGoogleClient?: boolean
  /** Another registration than EveryBox's own to sign in to Microsoft with, for organizations that ask for one */
  microsoftOAuthClientId?: string
  demoDismissed?: boolean
  aiAutoDetectDone?: boolean
  updateChannel?: UpdateChannel
  dateFormat?: DateFormatSetting
  firstDayOfWeek?: FirstDaySetting
  /** When "find free time" may offer a meeting */
  workingHours?: WorkingHours
}

export interface AssistantCard {
  threadId: string
  accountId: string
  senderName: string
  senderEmail: string
  subject: string
  date: number
  bucket: 'needs_you' | 'worth_a_look' | 'updates'
  badge: 'Urgent' | 'Reply' | 'Read' | 'Deadline' | 'Update'
  reason: string
}

export interface AssistantHistoryTurn {
  question: string
  answer: string
  referencedThreadIds?: string[]
  referencedEventIds?: string[]
}

export type AssistantProposedAction =
  | {
      id: string
      type: 'create_rule'
      label: string
      description: string
      rule: Omit<AutopilotRule, 'id' | 'runCount' | 'lastRunAt' | 'createdAt'>
      // Inbox threads that already meet the rule's own conditions, which "Enable Rule & … Now" acts on
      preview: { threadId: string; from: string; subject: string }[]
    }
  | {
      id: string
      type: 'trash_threads' | 'archive_threads' | 'mark_read' | 'mark_unread' | 'star_threads'
      label: string
      description: string
      threadIds: string[]
      // Every affected thread (sender address, subject) read from the database, newest first
      preview: { threadId: string; from: string; subject: string }[]
    }
  | {
      id: string
      type: 'move_threads'
      label: string
      description: string
      threadIds: string[]
      folderName: string
      preview: { threadId: string; from: string; subject: string }[]
    }
  | {
      id: string
      type: 'create_calendar_event'
      label: string
      description: string
      event: {
        title: string
        startAt: number
        endAt: number
        allDay: boolean
        location?: string
        description?: string
        attendees?: string[]
        accountId?: string
      }
    }
  | {
      id: string
      type: 'find_free_slots'
      label: string
      description: string
      durationMinutes: number
      rangeStartAt: number
      rangeEndAt: number
      slots: { startAt: number; endAt: number; label: string }[]
    }
  | {
      id: string
      type: 'draft_reply'
      label: string
      description: string
      threadId: string
      accountId: string
      to: string
      subject: string
      instruction: string
      draftBody?: string
      preview: { threadId: string; from: string; subject: string }[]
    }

export interface AIStreamEvent {
  requestId: string
  kind: 'assistant' | 'draft'
  delta: string
  accumulated?: string
  done?: boolean
  error?: string
}

export interface AssistantResponse {
  ok: boolean
  error?: string
  retryable?: boolean
  summary: string
  counts: { needsYou: number; worthALook: number; updates: number }
  dateRange: string
  cards: AssistantCard[]
  actions?: AssistantProposedAction[]
  followUps: string[]
  providerLabel: string
  usedCloudFailover?: boolean
  unconfigured?: boolean
}

export interface ThreadAISummary {
  ok?: boolean
  error?: string
  retryable?: boolean
  gist: string
  actionItems: string[]
  keyDates: string[]
  providerLabel: string
  unconfigured?: boolean
}

export type ThreadAIBundle =
  | 'action'
  | 'waiting'
  | 'fyi'
  | 'finance'
  | 'shipping'
  | 'newsletter'
  | 'promo'
  | 'cold_outreach'
  | 'security'

export interface ImplicitCalendarEvent {
  title: string
  startIso: string
  endIso?: string
  location?: string
  confidence: number
  notes?: string
  /** Calendar event ID once the user adds this implicit event to their calendar */
  addedEventId?: string
}

export interface ThreadAIMeta {
  threadId: string
  classifiedMsgAt: number
  bundle: ThreadAIBundle
  urgency: 0 | 1 | 2 | 3
  needsReply: boolean
  replyConfidence: number
  autoDraftWorthy: boolean
  aiReason: string
  hasImplicitEvent: boolean
  implicitEvent?: ImplicitCalendarEvent | null
  phishingRisk: 0 | 1 | 2
  expectsReply?: boolean
  matchedRuleIds?: string[]
  summary?: ThreadAISummary | null
  modelLabel: string
  updatedAt: number
}

export interface DecisionProviderTestResult {
  ok: boolean
  latencyMs: number
  detail: string
  modelLabel: string
}

/**
 * Decision AI & Thread Triage IPC contract to be implemented on `GlassmailAPI`
 * in `src/preload/index.ts` and `src/main/index.ts`.
 */
export interface DecisionAIIpcAPI {
  saveDecisionApiKey: (
    provider: 'jev' | 'openrouter' | 'gemini' | 'openai',
    apiKey: string
  ) => Promise<{ ok: boolean }>
  testDecisionProvider: (override?: Partial<DecisionAISettings>) => Promise<DecisionProviderTestResult>
  getThreadAiMeta: (threadId: string) => Promise<ThreadAIMeta | null>
  getThreadAiMetaBatch: (threadIds: string[]) => Promise<Record<string, ThreadAIMeta>>
  reclassifyThread: (threadId: string) => Promise<ThreadAIMeta | null>
  dismissPreDraft: (threadId: string) => Promise<{ ok: boolean }>
  createCalendarEventFromImplicit: (input: {
    accountId: string
    threadId: string
    event: ImplicitCalendarEvent
  }) => Promise<{ ok: boolean; id?: string; error?: string }>
}

export type HabitActionType =
  | 'archive'
  | 'trash'
  | 'move_folder'
  | 'star'
  | 'reply'
  | 'draft_accepted'
  | 'draft_dismissed'

export type SenderPreference = 'normal' | 'vip' | 'no_autodraft'

export interface HabitEvent {
  id: string
  senderEmail: string
  senderDomain: string
  bundle?: ThreadAIBundle | null
  action: HabitActionType
  folderName?: string | null
  hadOpened: boolean
  threadId?: string | null
  createdAt: number
}

export interface SenderProfile {
  senderEmail: string
  senderDomain: string
  displayName: string
  totalSeen: number
  repliedCount: number
  starredCount: number
  archivedUnreadCount: number
  trashedUnreadCount: number
  draftAcceptedCount: number
  draftDismissedCount: number
  movedFolders: Record<string, number>
  preference: SenderPreference
  preferenceLocked: boolean
  lastRepliedAt?: number | null
  updatedAt: number
}

export type HabitSuggestionKind =
  | 'sender_archive'
  | 'sender_trash'
  | 'sender_move'
  | 'bundle_archive'
  | 'bundle_move'

export interface HabitSuggestion {
  id: string
  kind: HabitSuggestionKind
  patternKey: string
  senderEmail?: string
  senderDomain?: string
  bundle?: ThreadAIBundle
  targetFolder?: string
  title: string
  reason: string
  rulePrompt: string
  sampleCount: number
  confidence: number
  status: 'pending' | 'accepted' | 'dismissed'
  createdAt: number
  resolvedAt?: number | null
}

export interface HabitSuggestionSample {
  threadId: string
  accountId: string
  accountEmail?: string
  accountColor?: string
  subject: string
  snippet: string
  bodyExcerpt: string
  fromName: string
  fromEmail: string
  date: number
  messageCount: number
  folderRole: Folder['role']
  folderName: string
  matchedAction?: HabitActionType | null
  matchedFolderName?: string | null
  matchedAt?: number | null
}

/**
 * Habit Learning & Rule Suggestions IPC contract to be implemented on `GlassmailAPI`
 * in `src/preload/index.ts` and `src/main/index.ts`.
 */
export interface HabitLearningIpcAPI {
  listHabitSuggestions: (status?: 'pending' | 'accepted' | 'dismissed' | 'all') => Promise<HabitSuggestion[]>
  getHabitSuggestionSamples: (suggestionId: string, limit?: number) => Promise<HabitSuggestionSample[]>
  acceptHabitSuggestion: (
    suggestionId: string
  ) => Promise<{ ok: boolean; rule?: AutopilotRule; error?: string }>
  dismissHabitSuggestion: (suggestionId: string) => Promise<{ ok: boolean }>
  listSenderProfiles: (limit?: number) => Promise<SenderProfile[]>
  setSenderPreference: (
    senderEmail: string,
    preference: SenderPreference,
    locked?: boolean
  ) => Promise<{ ok: boolean; profile?: SenderProfile }>
  undoAutopilotLog: (logId: string) => Promise<{ ok: boolean; error?: string }>
}

export interface ParsedSearchQuery {
  raw: string
  textQuery: string
  from?: string
  to?: string
  // With `to`: only mail the user sent counts, not mail from others addressed to that person
  sentByMe?: boolean
  hasAttachment?: boolean
  attachmentType?: string
  afterDate?: number
  beforeDate?: number
  folder?: string
  isUnread?: boolean
  pills: { label: string; key: string; value: string; rawText?: string }[]
}

export interface SubscriptionGroup {
  senderEmail: string
  senderName: string
  accountId: string
  count: number
  latestAt: number
  unsubscribeUrl?: string
  unsubscribeMailto?: string
  threadIds: string[]
}

export interface ComposerAttachment {
  id: string
  filename: string
  mimeType: string
  size: number
  localPath?: string
  remoteMessageId?: string
  remoteAttachmentId?: string
  /** A file of the email being forwarded, by its stored ids; the main process fetches it */
  forwardOf?: { messageId: string; attachmentId: string }
}

export interface SendEmailPayload {
  accountId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  replyToMessageId?: string
  threadId?: string
  draftThreadId?: string
  draftRemoteId?: string
  attachments?: ComposerAttachment[]
  scheduleAt?: number
  /** Tentative scheduling hold batch ids created while composing this message; finalized on send/save. */
  schedulingHoldBatchIds?: string[]
  /**
   * A calendar object sent with the message (a forwarded invite, a proposed new time). Only the
   * main process sets this: a message parsed from the window or a paired phone never carries it.
   */
  calendarPart?: OutgoingCalendarPart
}

export interface OutgoingCalendarPart {
  /** iTIP method named in the part's content type: REQUEST, COUNTER or REPLY. */
  method: 'REQUEST' | 'COUNTER' | 'REPLY'
  /** The complete VCALENDAR text. */
  content: string
  filename?: string
}

/** A different time an invited person suggests to the organizer. */
export interface ProposeNewTimePayload {
  startAt: number
  endAt: number
  /** A short note to the organizer. */
  comment?: string
}

export interface ProposeNewTimeResult {
  ok: boolean
  /**
   * `counter`: sent as a calendar counter-proposal the organizer's calendar can act on.
   * `email`: the account's service has no counter-proposal, so the organizer got an email that
   * states the proposed time and carries it as an attached calendar file.
   */
  delivery?: 'counter' | 'email'
  error?: string
}

export interface ForwardInvitePayload {
  to: string[]
  /** A short note placed above the meeting details. */
  note?: string
}

export type CalendarRsvpStatus = 'accepted' | 'tentative' | 'declined'

export interface CalendarRsvpResult {
  ok: boolean
  eventId?: string
  error?: string
  /** The answer was sent, but the meeting could not be put on the calendar */
  calendarError?: string
}

export interface CreateCalendarEventPayload {
  accountId: string
  calendarId?: string
  title: string
  description?: string
  location?: string
  startAt: number
  endAt: number
  allDay: boolean
  attendees?: string[]
  sendUpdates?: 'all' | 'none'
  /** An iCalendar rule without its name, such as FREQ=WEEKLY */
  recurrence?: string
  /** The zone whose clock a repeated event follows, such as America/Chicago */
  timeZone?: string
  /** Optional free/busy status for tentative scheduling holds ('tentative') or confirmed events ('busy') */
  showAs?: 'tentative' | 'busy'
}

export interface UpdateCalendarEventPayload {
  eventId: string
  title: string
  description?: string
  location?: string
  startAt: number
  endAt: number
  allDay: boolean
  attendees?: string[]
  sendUpdates?: 'all' | 'none'
  /** Optional free/busy status for tentative scheduling holds ('tentative') or confirmed events ('busy') */
  showAs?: 'tentative' | 'busy'
}

export interface OutlookCalendarInfo {
  storeName: string
  folderName: string
  folderPath: string
  itemCount: number
}

export interface OutlookStoreInfo {
  storeId: string
  displayName: string
  email: string
  storeType: string
  inboxCount: number
  unreadCount: number
  calendarPath?: string
}

export interface UpdateCommitSummary {
  sha: string
  subject: string
}

export interface UpdateProgressEvent {
  stage: UpdateProgressStage
  channel: UpdateChannel
  message: string
  percent?: number
  error?: string
  timestamp: number
}

export interface AppVersionInfo {
  appVersion: string
  baseTag: string
  commitsAhead: number
  shortSha?: string
  runningVersionDisplay: string
  isGitCheckout: boolean
  isPackaged: boolean
  gitBranch?: string
  /** Full commit SHA the running process was started from (git checkouts only). */
  runningSha?: string
  companionBridgeActive: boolean
}

export interface AppUpdateStatus {
  channel: UpdateChannel
  currentVersion: string
  runningVersionDisplay: string
  baseTag: string
  commitsAhead: number
  shortSha?: string
  isGitCheckout: boolean
  latestVersion?: string
  updateAvailable: boolean
  commitsBehind: number
  targetVersion?: string
  targetSha?: string
  targetSummary?: string
  recentCommits?: UpdateCommitSummary[]
  releaseUrl?: string
  releaseName?: string
  installerAssetName?: string
  installerDownloadUrl?: string
  publishedAt?: string
  canAutoApply: boolean
  applyMode: UpdateApplyMode
  applyBlockedReason?: string
  /**
   * The git checkout on disk already holds newer commits than the running process
   * (for example after a manual `git pull`); applying only needs a rebuild and restart.
   */
  restartRequired?: boolean
  companionBridgeActive: boolean
  progress?: UpdateProgressEvent
  checkedAt: number
  error?: string
}

export interface AppUpdateCheckOptions {
  channel?: UpdateChannel
  force?: boolean
}

export interface AppUpdateApplyOptions {
  channel?: UpdateChannel
}

export interface AppUpdateApplyResult {
  ok: boolean
  applyMode: UpdateApplyMode
  relaunching?: boolean
  openedUrl?: string
  installerPath?: string
  error?: string
}

export type {
  MeetingPrepAttachment,
  MeetingPrepAttendee,
  MeetingPrepDossier,
  MeetingPrepPastMeeting,
  MeetingPrepSummary,
  MeetingPrepThread
} from './meeting-prep'

export type {
  ConfirmSchedulingHoldPayload,
  ConfirmSchedulingHoldResult,
  CreateSchedulingHoldBatchPayload,
  CreateSchedulingHoldsResult,
  FinalizeSchedulingHoldsOnSendPayload,
  HoldReplyMatch,
  ReleaseSchedulingHoldsResult,
  SchedulingHoldBatch,
  SchedulingHoldBatchStatus,
  SchedulingHoldSlot,
  SchedulingHoldSlotStatus
} from './scheduling-holds'
