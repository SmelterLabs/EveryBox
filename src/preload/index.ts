import { contextBridge, ipcRenderer } from 'electron'
import type {
  AIStreamEvent,
  Account,
  AccountSyncProgress,
  AddImapAccountResult,
  AppSettings,
  AppUpdateApplyOptions,
  AppUpdateApplyResult,
  AppUpdateCheckOptions,
  AppUpdateStatus,
  AppVersionInfo,
  AssistantHistoryTurn,
  AssistantResponse,
  AutopilotLogEntry,
  AutopilotRule,
  AutopilotRulePreviewResult,
  CalendarEvent,
  CalendarRsvpResult,
  CalendarRsvpStatus,
  ForwardInvitePayload,
  ProposeNewTimePayload,
  ProposeNewTimeResult,
  CalendarSyncResult,
  ComposerAttachment,
  ComposerAutosave,
  ConfirmSchedulingHoldPayload,
  ConfirmSchedulingHoldResult,
  CreateCalendarEventPayload,
  CreateReminderPayload,
  CreateSchedulingHoldBatchPayload,
  CreateSchedulingHoldsResult,
  DataUpdatedPayload,
  DecisionAIIpcAPI,
  DecisionAISettings,
  DecisionProviderTestResult,
  DeletedThreadFolder,
  EditAccountInput,
  EditAccountResult,
  Folder,
  FolderCreateInput,
  FolderCrudIpcAPI,
  FolderDeleteInput,
  FolderDeletePreview,
  FolderMoveInput,
  FolderMutationResult,
  FolderPrefsInput,
  FolderRenameInput,
  HabitLearningIpcAPI,
  HabitSuggestion,
  HabitSuggestionSample,
  ImplicitCalendarEvent,
  LocalAIStatus,
  MailDiscoveryResult,
  MailMutationResult,
  MailboxId,
  MeetingPrepDossier,
  MeetingPrepSummary,
  OutlookCalendarInfo,
  ReleaseSchedulingHoldsResult,
  SchedulingHoldBatch,
  OutlookStoreInfo,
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
  ThreadAISummary,
  ThreadDetail,
  ThreadPreDraft,
  ThreadStateFingerprint,
  ThreadSummary,
  UpdateCalendarEventPayload,
  UpdateProgressEvent,
  VoiceProfile,
  VoiceProfileKind,
  WaitingOnYouItem,
  Workspace
} from '../shared/types'
import type { SenderRule, SenderRuleChange } from '../../packages/shared/src/sender-rules'
import type { MovedMessage } from '../main/mail/spam'

const REGION_ARG = '--everybox-region='

const api = {
  /** The Windows region format (for example "en-GB"), which can differ from the app's language */
  systemLocale: process.argv.find((arg) => arg.startsWith(REGION_ARG))?.slice(REGION_ARG.length) || '',

  // Events
  onDataUpdated: (cb: (payload?: DataUpdatedPayload) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, payload?: DataUpdatedPayload) => cb(payload)
    ipcRenderer.on('glassmail:data-updated', handler)
    return () => {
      ipcRenderer.removeListener('glassmail:data-updated', handler)
    }
  },
  onSyncProgress: (cb: (progress: AccountSyncProgress) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, progress: AccountSyncProgress) => cb(progress)
    ipcRenderer.on('accounts:sync-progress', handler)
    return () => {
      ipcRenderer.removeListener('accounts:sync-progress', handler)
    }
  },
  onFocusThread: (cb: (threadId: string) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, threadId: string) => cb(threadId)
    ipcRenderer.on('glassmail:focus-thread', handler)
    return () => {
      ipcRenderer.removeListener('glassmail:focus-thread', handler)
    }
  },
  onPopoutThreadDeleted: (cb: (deleted: DeletedThreadFolder) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, deleted: DeletedThreadFolder) => cb(deleted)
    ipcRenderer.on('glassmail:popout-thread-deleted', handler)
    return () => {
      ipcRenderer.removeListener('glassmail:popout-thread-deleted', handler)
    }
  },
  onReminderDue: (cb: (reminderId: string) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, reminderId: string) => cb(reminderId)
    ipcRenderer.on('glassmail:reminder-due', handler)
    return () => {
      ipcRenderer.removeListener('glassmail:reminder-due', handler)
    }
  },
  onHabitSuggestion: (cb: (suggestion: HabitSuggestion) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, suggestion: HabitSuggestion) => cb(suggestion)
    ipcRenderer.on('habits:new-suggestion', handler)
    return () => {
      ipcRenderer.removeListener('habits:new-suggestion', handler)
    }
  },
  onAIStream: (cb: (event: AIStreamEvent) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, event: AIStreamEvent) => cb(event)
    ipcRenderer.on('ai:stream', handler)
    return () => {
      ipcRenderer.removeListener('ai:stream', handler)
    }
  },

  // Settings & Secrets
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings: AppSettings): Promise<{ ok: boolean }> => ipcRenderer.invoke('settings:save', settings),
  setSecret: (key: string, value: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('secrets:set', key, value),
  hasSecret: (key: string): Promise<boolean> => ipcRenderer.invoke('secrets:has', key),

  // Accounts & Workspaces
  listAccounts: (): Promise<Account[]> => ipcRenderer.invoke('accounts:list'),
  clearDemoAccounts: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('accounts:clear-demo'),
  restoreDemoAccounts: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('accounts:restore-demo'),
  importGoogleOAuthJson: (): Promise<{
    ok: boolean
    clientId?: string
    cancelled?: boolean
    error?: string
  }> => ipcRenderer.invoke('accounts:import-google-oauth-json'),
  deleteAccount: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('accounts:delete', id),
  updateAccount: (account: Account): Promise<{ ok: boolean }> => ipcRenderer.invoke('accounts:update', account),
  editAccount: (input: EditAccountInput): Promise<EditAccountResult> =>
    ipcRenderer.invoke('accounts:edit', input),
  reorderAccounts: (accountIds: string[]): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('accounts:reorder', accountIds),
  discoverMailAccount: (emailOrDomain: string): Promise<MailDiscoveryResult> =>
    ipcRenderer.invoke('accounts:discover-mail', emailOrDomain),
  connectGmail: (loginHint?: string): Promise<{ ok: boolean; accountId?: string; email?: string; error?: string }> =>
    ipcRenderer.invoke('accounts:connect-gmail', loginHint),
  /** Ends a Google or Microsoft sign-in that still waits for the browser. */
  cancelSignIn: (): Promise<void> => ipcRenderer.invoke('accounts:cancel-sign-in'),
  /** Opens the Microsoft sign-in page; `loginHint` is the address of an account that has to sign in again. */
  connectMicrosoft: (
    loginHint?: string
  ): Promise<{ ok: boolean; accountId?: string; email?: string; needsClientId?: boolean; error?: string }> =>
    ipcRenderer.invoke('accounts:connect-microsoft', loginHint),
  addImapAccount: (input: Record<string, unknown>): Promise<AddImapAccountResult> =>
    ipcRenderer.invoke('accounts:add-imap', input),
  listOutlookStores: (): Promise<{ available: boolean; stores: OutlookStoreInfo[]; error?: string }> =>
    ipcRenderer.invoke('accounts:list-outlook-stores'),
  connectOutlookLocalAccount: (input: {
    name?: string
    email: string
    storeName: string
    calendarPath?: string
  }): Promise<{ ok: boolean; accountId?: string; error?: string }> =>
    ipcRenderer.invoke('accounts:connect-outlook-local', input),

  listWorkspaces: (): Promise<Workspace[]> => ipcRenderer.invoke('workspaces:list'),
  saveWorkspace: (ws: Workspace): Promise<{ ok: boolean }> => ipcRenderer.invoke('workspaces:save', ws),
  deleteWorkspace: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('workspaces:delete', id),

  // Mail
  listFolders: (accountIds?: string[]): Promise<Folder[]> => ipcRenderer.invoke('folders:list', accountIds),
  createFolder: (input: FolderCreateInput): Promise<FolderMutationResult> =>
    ipcRenderer.invoke('folders:create', input),
  renameFolder: (input: FolderRenameInput): Promise<FolderMutationResult> =>
    ipcRenderer.invoke('folders:rename', input),
  moveFolder: (input: FolderMoveInput): Promise<FolderMutationResult> =>
    ipcRenderer.invoke('folders:move', input),
  reorderFolders: (accountId: string, orderedFolderIds: string[]): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('folders:reorder', accountId, orderedFolderIds),
  deleteFolder: (input: FolderDeleteInput): Promise<FolderMutationResult> =>
    ipcRenderer.invoke('folders:delete', input),
  getFolderDeletePreview: (folderId: string): Promise<FolderDeletePreview | null> =>
    ipcRenderer.invoke('folders:delete-preview', folderId),
  updateFolderPrefs: (input: FolderPrefsInput): Promise<FolderMutationResult> =>
    ipcRenderer.invoke('folders:update-prefs', input),
  syncSingleFolder: (
    accountId: string,
    folderPath: string
  ): Promise<{ ok: boolean; synced: number; deleted?: number; changed?: boolean }> =>
    ipcRenderer.invoke('folders:sync-one', accountId, folderPath),
  getMailboxCounts: (accountIds?: string[]): Promise<Record<string, number>> =>
    ipcRenderer.invoke('mail:counts', accountIds),
  listThreads: (opts: {
    accountIds?: string[]
    mailbox: MailboxId
    category?: 'all' | 'people' | 'updates'
    folderName?: string
  }): Promise<ThreadSummary[]> => ipcRenderer.invoke('mail:list-threads', opts),
  getThreadState: (threadId: string): Promise<ThreadStateFingerprint | null> =>
    ipcRenderer.invoke('mail:thread-state', threadId),
  getThread: (threadId: string): Promise<ThreadDetail | null> => ipcRenderer.invoke('mail:get-thread', threadId),
  searchMail: (
    query: string,
    accountIds?: string[],
    includeTrashAndJunk?: boolean
  ): Promise<{ parsed: ParsedSearchQuery; threads: ThreadSummary[] }> =>
    ipcRenderer.invoke('mail:search', query, accountIds, includeTrashAndJunk),
  syncAll: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('mail:sync-all'),
  syncFolder: (
    folderName: string,
    accountIds?: string[]
  ): Promise<{ ok: boolean; synced: number; deleted?: number; changed?: boolean }> =>
    ipcRenderer.invoke('mail:sync-folder', folderName, accountIds),
  setRead: (threadIds: string[], isRead: boolean): Promise<MailMutationResult> =>
    ipcRenderer.invoke('mail:set-read', threadIds, isRead),
  setStarred: (threadIds: string[], isStarred: boolean): Promise<MailMutationResult> =>
    ipcRenderer.invoke('mail:set-starred', threadIds, isStarred),
  // undo: messages that were in Trash before the move that is taken back stay there
  moveThreads: (
    threadIds: string[],
    folderRole: Folder['role'],
    folderName?: string,
    undo?: boolean
  ): Promise<MailMutationResult> => ipcRenderer.invoke('mail:move', threadIds, folderRole, folderName, undo),
  markSpam: (
    threadIds: string[],
    spam: boolean
  ): Promise<{ ok: boolean; change?: SenderRuleChange; moved?: MovedMessage[]; error?: string }> =>
    ipcRenderer.invoke('mail:mark-spam', threadIds, spam),
  undoSpam: (moved: MovedMessage[], change: SenderRuleChange, wasSpam: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('mail:undo-spam', moved, change, wasSpam),
  listSenderRules: (): Promise<SenderRule[]> => ipcRenderer.invoke('sender-rules:list'),
  removeSenderRule: (sender: string): Promise<SenderRule[]> => ipcRenderer.invoke('sender-rules:remove', sender),
  moveThreadsToAccount: (
    threadIds: string[],
    targetAccountId: string,
    folderRole: Folder['role'],
    folderName?: string
  ): Promise<{ ok: boolean; movedThreads: number; movedMessages: number; error?: string }> =>
    ipcRenderer.invoke('mail:move-to-account', threadIds, targetAccountId, folderRole, folderName),
  snoozeThreads: (threadIds: string[], untilMs: number | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('mail:snooze', threadIds, untilMs),
  /** Gmail conversations are not deleted; they are named in the answer, with the Gmail drafts it discarded. */
  /** Removes one saved draft, and nothing else of its conversation. */
  discardDraft: (
    accountId: string,
    draftRemoteId: string,
    opts?: { preserveSchedulingHolds?: boolean }
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('mail:discard-draft', accountId, draftRemoteId, opts),
  deleteThreadsPermanently: (
    threadIds: string[],
    opts?: { preserveSchedulingHolds?: boolean }
  ): Promise<{ ok: boolean; gmailToTrash?: string[]; gmailInTrash?: string[]; gmailDrafts?: string[] }> =>
    ipcRenderer.invoke('mail:delete-permanently', threadIds, opts),
  emptyFolder: (role: 'trash' | 'junk', accountIds?: string[]): Promise<{ ok: boolean; gmailLeft?: boolean }> =>
    ipcRenderer.invoke('mail:empty-folder', role, accountIds),
  sendEmail: (payload: SendEmailPayload): Promise<{ ok: boolean; scheduledId?: string; error?: string; maybeSent?: boolean }> =>
    ipcRenderer.invoke('mail:send', payload),
  saveDraft: (
    payload: SendEmailPayload
  ): Promise<{
    ok: boolean
    draftId?: string
    draftThreadId?: string
    draftRemoteId?: string
    localOnly?: boolean
    /** Attached files the draft was saved without, because they are not where they were */
    missingFiles?: string[]
    error?: string
  }> => ipcRenderer.invoke('mail:save-draft', payload),
  getComposerAutosave: (draftKey: string, accountId?: string): Promise<ComposerAutosave | null> =>
    ipcRenderer.invoke('composer:autosave-get', draftKey, accountId),
  saveComposerAutosave: (input: {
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
  }): Promise<{ ok: boolean; id?: string; updatedAt?: number; needsFullQuote?: boolean; error?: string }> =>
    ipcRenderer.invoke('composer:autosave-save', input),
  deleteComposerAutosave: (draftKey: string, accountId?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('composer:autosave-delete', draftKey, accountId),
  pickAttachmentFiles: (): Promise<ComposerAttachment[]> => ipcRenderer.invoke('dialog:pick-attachments'),
  prepareForwardedFiles: (
    files: NonNullable<ComposerAttachment['forwardOf']>[]
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('mail:prepare-forwarded-files', files),
  openAttachment: (input: {
    accountId: string
    filename: string
    mimeType?: string
    localPath?: string
    remoteMessageId?: string
    remoteAttachmentId?: string
    forwardOf?: ComposerAttachment['forwardOf']
    folderRole?: Folder['role']
    folderName?: string
  }): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('mail:open-attachment', input),
  downloadAttachment: (input: {
    accountId: string
    filename: string
    mimeType?: string
    localPath?: string
    remoteMessageId?: string
    remoteAttachmentId?: string
    folderRole?: Folder['role']
    folderName?: string
    revealInFolder?: boolean
  }): Promise<{ ok: boolean; filePath?: string; filename?: string; error?: string }> =>
    ipcRenderer.invoke('mail:download-attachment', input),
  saveAttachmentAs: (input: {
    accountId: string
    filename: string
    mimeType?: string
    localPath?: string
    remoteMessageId?: string
    remoteAttachmentId?: string
    folderRole?: Folder['role']
    folderName?: string
  }): Promise<{ ok: boolean; cancelled?: boolean; filePath?: string; error?: string }> =>
    ipcRenderer.invoke('mail:save-attachment-as', input),
  saveAllAttachments: (
    inputs: {
      accountId: string
      filename: string
      mimeType?: string
      localPath?: string
      remoteMessageId?: string
      remoteAttachmentId?: string
      folderRole?: Folder['role']
      folderName?: string
    }[]
  ): Promise<{ ok: boolean; cancelled?: boolean; savedCount?: number; folderPath?: string; error?: string }> =>
    ipcRenderer.invoke('mail:save-all-attachments', inputs),
  getFileIcon: (ext: string): Promise<string | null> => ipcRenderer.invoke('util:file-icon', ext),
  listSubscriptions: (accountIds?: string[]): Promise<SubscriptionGroup[]> =>
    ipcRenderer.invoke('mail:subscriptions', accountIds),
  listScheduledEmails: (accountIds?: string[]): Promise<ScheduledEmail[]> =>
    ipcRenderer.invoke('mail:scheduled-list', accountIds),
  cancelScheduledEmail: (id: string): Promise<{ ok: boolean; schedulingHoldBatchIds?: string[]; error?: string }> =>
    ipcRenderer.invoke('mail:scheduled-cancel', id),
  retryScheduledEmail: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('mail:scheduled-retry', id),
  listFailedRemoteMutations: (accountIds?: string[]): Promise<RemoteMutationOutboxItem[]> =>
    ipcRenderer.invoke('mail:outbox-list', accountIds),
  retryRemoteMutation: (id?: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('mail:outbox-retry', id),
  dismissRemoteMutation: (id?: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('mail:outbox-dismiss', id),
  notifyNetworkOnline: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('app:network-online'),

  // Snippets
  listSnippets: (): Promise<Snippet[]> => ipcRenderer.invoke('snippets:list'),
  saveSnippet: (s: Snippet): Promise<{ ok: boolean }> => ipcRenderer.invoke('snippets:save', s),
  deleteSnippet: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('snippets:delete', id),

  // Combined Calendar
  listCalendarEvents: (startAt: number, endAt: number, accountIds?: string[]): Promise<CalendarEvent[]> =>
    ipcRenderer.invoke('calendar:list', startAt, endAt, accountIds),
  getMeetingPrep: (eventId: string, accountIds?: string[]): Promise<MeetingPrepDossier | null> =>
    ipcRenderer.invoke('calendar:meeting-prep', eventId, accountIds),
  getMeetingPrepSummaries: (
    eventIds: string[],
    accountIds?: string[]
  ): Promise<Record<string, MeetingPrepSummary>> =>
    ipcRenderer.invoke('calendar:meeting-prep-summaries', eventIds, accountIds),
  findCalendarEventForInvite: (input: {
    accountId: string
    uid?: string
    startAt?: number
    title?: string
  }): Promise<CalendarEvent | null> => ipcRenderer.invoke('calendar:find-for-invite', input),
  syncCalendars: (): Promise<CalendarSyncResult> => ipcRenderer.invoke('calendar:sync'),
  syncCalendarRange: (startAt: number, endAt: number, accountIds?: string[]): Promise<CalendarSyncResult> =>
    ipcRenderer.invoke('calendar:sync-range', startAt, endAt, accountIds),
  createCalendarEvent: (payload: CreateCalendarEventPayload): Promise<{ ok: boolean; id?: string; error?: string }> =>
    ipcRenderer.invoke('calendar:create', payload),
  updateCalendarEvent: (payload: UpdateCalendarEventPayload): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:update', payload),
  respondToCalendarEvent: (eventId: string, response: CalendarRsvpStatus): Promise<CalendarRsvpResult> =>
    ipcRenderer.invoke('calendar:respond-event', eventId, response),
  respondToInvite: (
    threadId: string,
    messageId: string,
    response: CalendarRsvpStatus
  ): Promise<CalendarRsvpResult> => ipcRenderer.invoke('calendar:respond-invite', threadId, messageId, response),
  proposeInviteNewTime: (
    threadId: string,
    messageId: string,
    proposal: ProposeNewTimePayload
  ): Promise<ProposeNewTimeResult> => ipcRenderer.invoke('calendar:propose-new-time', threadId, messageId, proposal),
  forwardInvite: (
    threadId: string,
    messageId: string,
    payload: ForwardInvitePayload
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:forward-invite', threadId, messageId, payload),
  addInviteToCalendar: (threadId: string, messageId: string): Promise<{ ok: boolean; id?: string; error?: string }> =>
    ipcRenderer.invoke('calendar:add-invite', threadId, messageId),
  markImplicitEventAdded: (threadId: string, eventId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('calendar:mark-implicit-added', threadId, eventId),
  createSchedulingHolds: (
    payload: CreateSchedulingHoldBatchPayload
  ): Promise<CreateSchedulingHoldsResult> =>
    ipcRenderer.invoke('calendar:create-scheduling-holds', payload),
  listSchedulingHolds: (threadId: string): Promise<SchedulingHoldBatch[]> =>
    ipcRenderer.invoke('calendar:list-scheduling-holds', threadId),
  listDraftSchedulingHolds: (draftKey: string, accountId?: string): Promise<SchedulingHoldBatch[]> =>
    ipcRenderer.invoke('calendar:list-draft-scheduling-holds', draftKey, accountId),
  rebindDraftSchedulingHolds: (
    batchIds: string[],
    accountId: string,
    nextDraftKey: string,
    subject?: string,
    recipients?: string[]
  ): Promise<number> =>
    ipcRenderer.invoke(
      'calendar:rebind-draft-scheduling-holds',
      batchIds,
      accountId,
      nextDraftKey,
      subject,
      recipients
    ),
  confirmSchedulingHold: (
    payload: ConfirmSchedulingHoldPayload
  ): Promise<ConfirmSchedulingHoldResult> =>
    ipcRenderer.invoke('calendar:confirm-scheduling-hold', payload),
  releaseSchedulingHolds: (batchId: string): Promise<ReleaseSchedulingHoldsResult> =>
    ipcRenderer.invoke('calendar:release-scheduling-holds', batchId),
  removeCancelledInvite: (threadId: string, messageId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:remove-cancelled-invite', threadId, messageId),
  confirmCalendarDelete: (eventIds: string[], onlyThisDate?: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:confirm-delete', eventIds, onlyThisDate),
  deleteCalendarEvent: (eventId: string, onlyThisDate?: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:delete', eventId, onlyThisDate),
  importIcsCalendar: (
    accountId: string
  ): Promise<{ ok: boolean; imported: number; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:import-ics', accountId),
  exportIcsCalendar: (
    accountIds?: string[]
  ): Promise<{ ok: boolean; count: number; filePath?: string; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('calendar:export-ics', accountIds),
  listOutlookCalendars: (): Promise<{ available: boolean; calendars: OutlookCalendarInfo[]; error?: string }> =>
    ipcRenderer.invoke('calendar:outlook-list'),
  importOutlookCalendar: (
    accountId: string,
    folderPath: string
  ): Promise<{ ok: boolean; imported: number; calendarName?: string; notice?: string; error?: string }> =>
    ipcRenderer.invoke('calendar:outlook-import', accountId, folderPath),

  // AI Suite
  detectLocalAI: (overrides?: {
    localOpenAiUrl?: string
    ollamaUrl?: string
    lmStudioUrl?: string
    forceRefresh?: boolean
    force?: boolean
  }): Promise<LocalAIStatus> => ipcRenderer.invoke('ai:detect-local', overrides),
  autoDetectAndSelectAI: (): Promise<{
    ok: boolean
    configured: boolean
    declined?: boolean
    providerLabel?: string
    status: LocalAIStatus
  }> => ipcRenderer.invoke('ai:auto-detect-and-select'),
  askAssistant: (
    question: string,
    accountIds?: string[],
    askedAbout?: { subject: string; text: string },
    history?: AssistantHistoryTurn[],
    requestId?: string
  ): Promise<AssistantResponse> => ipcRenderer.invoke('ai:ask', question, accountIds, askedAbout, history, requestId),
  summarizeThread: (threadId: string, forceRefresh?: boolean): Promise<ThreadAISummary> =>
    ipcRenderer.invoke('ai:summarize', threadId, forceRefresh),
  draftReply: (opts: {
    accountId: string
    threadId?: string
    recipientEmails?: string[]
    instruction: string
    voiceProfileId?: string
  }): Promise<{ draft: string; providerLabel: string; error?: string }> => ipcRenderer.invoke('ai:draft', opts),

  // Decision AI & Thread Triage
  saveDecisionApiKey: (
    provider: 'jev' | 'openrouter' | 'gemini' | 'openai',
    apiKey: string
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('ai:saveDecisionApiKey', provider, apiKey),
  testDecisionProvider: (override?: Partial<DecisionAISettings>): Promise<DecisionProviderTestResult> =>
    ipcRenderer.invoke('ai:testDecisionProvider', override),
  getThreadAiMeta: (threadId: string): Promise<ThreadAIMeta | null> =>
    ipcRenderer.invoke('ai:getThreadMeta', threadId),
  getThreadAiMetaBatch: (threadIds: string[]): Promise<Record<string, ThreadAIMeta>> =>
    ipcRenderer.invoke('ai:getThreadMetaBatch', threadIds),
  reclassifyThread: (threadId: string): Promise<ThreadAIMeta | null> =>
    ipcRenderer.invoke('ai:reclassifyThread', threadId),
  dismissPreDraft: (threadId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ai:dismissPreDraft', threadId),
  createCalendarEventFromImplicit: (input: {
    accountId: string
    threadId: string
    event: ImplicitCalendarEvent
  }): Promise<{ ok: boolean; id?: string; error?: string }> =>
    ipcRenderer.invoke('calendar:createFromImplicitEvent', input),

  // Reminders
  listReminders: (accountIds?: string[]): Promise<Reminder[]> => ipcRenderer.invoke('reminders:list', accountIds),
  createReminder: (payload: CreateReminderPayload): Promise<Reminder> =>
    ipcRenderer.invoke('reminders:create', payload),
  completeReminder: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('reminders:complete', id),
  snoozeReminder: (id: string, dueAt: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('reminders:snooze', id, dueAt),
  deleteReminder: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('reminders:delete', id),

  // AI Pre-Drafts
  listPreDrafts: (): Promise<ThreadPreDraft[]> => ipcRenderer.invoke('predrafts:list'),
  getPreDraft: (threadId: string): Promise<ThreadPreDraft | null> => ipcRenderer.invoke('predrafts:get', threadId),
  generatePreDraft: (opts: {
    threadId: string
    accountId: string
    instruction?: string
    voiceProfileId?: string
    requestId?: string
  }): Promise<{
    ok: boolean
    preDraft?: ThreadPreDraft
    error?: string
    providerLabel?: string
    unconfigured?: boolean
    retryable?: boolean
    usedCloudFailover?: boolean
  }> => ipcRenderer.invoke('predrafts:generate', opts),
  deletePreDraft: (threadId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('predrafts:delete', threadId),
  deletePreDraftsBySender: (senderEmail: string): Promise<{ ok: boolean; removed: number }> =>
    ipcRenderer.invoke('predrafts:delete-by-sender', senderEmail),
  clearAllPreDrafts: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('predrafts:clear-all'),

  // Autopilot
  listAutopilotRules: (): Promise<AutopilotRule[]> => ipcRenderer.invoke('autopilot:list-rules'),
  compileAutopilotRule: (
    prompt: string
  ): Promise<{ rule: Omit<AutopilotRule, 'id' | 'runCount' | 'lastRunAt' | 'createdAt'>; usedAI: boolean }> =>
    ipcRenderer.invoke('autopilot:compile-rule', prompt),
  previewAutopilotRule: (
    rule: Omit<AutopilotRule, 'id' | 'runCount' | 'lastRunAt' | 'createdAt'> & { id?: string }
  ): Promise<AutopilotRulePreviewResult> => ipcRenderer.invoke('autopilot:preview-rule', rule),
  saveAutopilotRule: (rule: AutopilotRule): Promise<AutopilotRule> => ipcRenderer.invoke('autopilot:save-rule', rule),
  updateAutopilotRule: (
    ruleId: string,
    patch: Partial<Pick<AutopilotRule, 'name' | 'prompt' | 'enabled' | 'conditions' | 'actions'>>
  ): Promise<{ ok: boolean; rule?: AutopilotRule; error?: string }> =>
    ipcRenderer.invoke('autopilot:update-rule', ruleId, patch),
  toggleAutopilotRule: (id: string, enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('autopilot:toggle-rule', id, enabled),
  deleteAutopilotRule: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('autopilot:delete-rule', id),
  runAutopilotNow: (): Promise<{ actionsTaken: number }> => ipcRenderer.invoke('autopilot:run-now'),
  getWaitingOnYou: (accountIds?: string[], useAI?: boolean): Promise<WaitingOnYouItem[]> =>
    ipcRenderer.invoke('mail:waiting-on-you', accountIds, useAI),
  listAutopilotLogs: (limit?: number): Promise<AutopilotLogEntry[]> => ipcRenderer.invoke('autopilot:list-logs', limit),
  undoAutopilotLog: (
    logId: string,
    pauseRuleOrThreadId?: boolean | string,
    legacyUndoAction?: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (typeof pauseRuleOrThreadId === 'boolean' || pauseRuleOrThreadId === undefined) {
      return ipcRenderer.invoke('autopilot:undoLog', logId, pauseRuleOrThreadId)
    }
    return ipcRenderer.invoke('autopilot:undo-log', logId, pauseRuleOrThreadId, legacyUndoAction)
  },

  // Habit Learning & Rule Suggestions
  listHabitSuggestions: (status?: 'pending' | 'accepted' | 'dismissed' | 'all'): Promise<HabitSuggestion[]> =>
    ipcRenderer.invoke('habits:listSuggestions', status),
  getHabitSuggestionSamples: (suggestionId: string, limit?: number): Promise<HabitSuggestionSample[]> =>
    ipcRenderer.invoke('habits:getSuggestionSamples', suggestionId, limit),
  acceptHabitSuggestion: (
    suggestionId: string
  ): Promise<{ ok: boolean; rule?: AutopilotRule; error?: string }> =>
    ipcRenderer.invoke('habits:acceptSuggestion', suggestionId),
  dismissHabitSuggestion: (suggestionId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('habits:dismissSuggestion', suggestionId),
  listSenderProfiles: (limit?: number): Promise<SenderProfile[]> =>
    ipcRenderer.invoke('habits:listSenderProfiles', limit),
  setSenderPreference: (
    senderEmail: string,
    preference: SenderPreference,
    locked?: boolean
  ): Promise<{ ok: boolean; profile?: SenderProfile }> =>
    ipcRenderer.invoke('habits:setSenderPreference', senderEmail, preference, locked),

  // Voice Profiles
  listVoiceProfiles: (): Promise<VoiceProfile[]> => ipcRenderer.invoke('voices:list'),
  learnVoiceProfile: (opts: {
    id?: string
    kind: VoiceProfileKind
    name: string
    description: string
    accountIds: string[]
    recipientFilter?: string
  }): Promise<{ profile?: VoiceProfile; providerLabel: string; error?: string }> =>
    ipcRenderer.invoke('voices:learn', opts),
  saveVoiceProfile: (profile: VoiceProfile): Promise<{ ok: boolean }> => ipcRenderer.invoke('voices:save', profile),
  deleteVoiceProfile: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('voices:delete', id),
  previewVoiceSample: (opts: {
    voice: VoiceProfile
    scenario?: string
    accountName?: string
  }): Promise<{ sample: string; providerLabel: string; error?: string }> =>
    ipcRenderer.invoke('voices:preview-sample', opts),

  // Utilities & MCP
  copyText: (text: string, notifyLabel?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('util:copy-text', text, notifyLabel),
  openExternal: (url: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('util:open-external', url),
  openThreadWindow: (threadId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('window:open-thread', threadId),
  /** Closes the calling pop-out; `deleted` makes the main window offer Undo */
  closeThreadWindowAfterDelete: (deleted?: DeletedThreadFolder): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('window:close-after-delete', deleted),
  getMcpConfig: (): Promise<string> => ipcRenderer.invoke('mcp:get-config'),
  copyMcpConfig: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('mcp:copy-config'),

  // App Version & Updates
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  getVersionInfo: (): Promise<AppVersionInfo> => ipcRenderer.invoke('app:getVersionInfo'),
  checkForUpdates: (opts?: AppUpdateCheckOptions): Promise<AppUpdateStatus> =>
    ipcRenderer.invoke('app:checkForUpdates', opts),
  applyUpdate: (opts?: AppUpdateApplyOptions): Promise<AppUpdateApplyResult> =>
    ipcRenderer.invoke('app:applyUpdate', opts),
  onUpdateProgress: (cb: (event: UpdateProgressEvent) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, event: UpdateProgressEvent) => cb(event)
    ipcRenderer.on('app:update-progress', handler)
    return () => {
      ipcRenderer.removeListener('app:update-progress', handler)
    }
  },
  onUpdateStatus: (cb: (status: AppUpdateStatus) => void): (() => void) => {
    const handler = (_: Electron.IpcRendererEvent, status: AppUpdateStatus) => cb(status)
    ipcRenderer.on('app:update-status', handler)
    return () => {
      ipcRenderer.removeListener('app:update-status', handler)
    }
  },

  // Desktop Companion Bridge (Mobile Pairing)
  getCompanionStatus: (): Promise<{
    enabled: boolean
    running: boolean
    port: number
    hostName: string
    urls: string[]
    addresses: Array<{ url: string; label: string; kind: 'lan' | 'vpn'; interfaceName: string }>
    hasPairedToken: boolean
    devices: Array<{ id: string; deviceName: string; pairedAt: number; lastSeenAt: number | null }>
    pairingLink: string | null
    pairingExpiresAt: number | null
    bindError: string | null
    bindErrorCode: string | null
    bindRetrying: boolean
  }> => ipcRenderer.invoke('companion:status'),
  setCompanionEnabled: (enabled: boolean): Promise<{
    enabled: boolean
    running: boolean
    port: number
    hostName: string
    urls: string[]
    addresses: Array<{ url: string; label: string; kind: 'lan' | 'vpn'; interfaceName: string }>
    hasPairedToken: boolean
    devices: Array<{ id: string; deviceName: string; pairedAt: number; lastSeenAt: number | null }>
    pairingLink: string | null
    pairingExpiresAt: number | null
    bindError: string | null
    bindErrorCode: string | null
    bindRetrying: boolean
  }> => ipcRenderer.invoke('companion:set-enabled', enabled),
  generateCompanionPairingCode: (): Promise<{
    link: string
    expiresAt: number
    urls: string[]
  }> => ipcRenderer.invoke('companion:generate-code'),
  revokeCompanionTokens: (): Promise<{
    enabled: boolean
    running: boolean
    port: number
    hostName: string
    urls: string[]
    addresses: Array<{ url: string; label: string; kind: 'lan' | 'vpn'; interfaceName: string }>
    hasPairedToken: boolean
    devices: Array<{ id: string; deviceName: string; pairedAt: number; lastSeenAt: number | null }>
    pairingLink: string | null
    pairingExpiresAt: number | null
    bindError: string | null
    bindErrorCode: string | null
    bindRetrying: boolean
  }> => ipcRenderer.invoke('companion:revoke-tokens'),
  revokeCompanionDevice: (deviceId: string): Promise<{
    enabled: boolean
    running: boolean
    port: number
    hostName: string
    urls: string[]
    addresses: Array<{ url: string; label: string; kind: 'lan' | 'vpn'; interfaceName: string }>
    hasPairedToken: boolean
    devices: Array<{ id: string; deviceName: string; pairedAt: number; lastSeenAt: number | null }>
    pairingLink: string | null
    pairingExpiresAt: number | null
    bindError: string | null
    bindErrorCode: string | null
    bindRetrying: boolean
  }> => ipcRenderer.invoke('companion:revoke-device', deviceId),

  // Contact Autocomplete
  searchContacts: (
    query: string,
    limit?: number
  ): Promise<{ email: string; name: string; sentCount: number; receivedCount: number; lastContactedAt: number }[]> =>
    ipcRenderer.invoke('mail:search-contacts', query, limit),
  deleteContact: (email: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('mail:delete-contact', email),
  getContactCount: (): Promise<number> => ipcRenderer.invoke('mail:contact-count'),
  harvestContacts: (
    accountId?: string
  ): Promise<{
    ok: boolean
    imported: number
    totalContacts: number
    byAccount: { accountId: string; email: string; imported: number; error?: string }[]
  }> => ipcRenderer.invoke('mail:harvest-contacts', accountId)
}

export type GlassmailAPI = typeof api
// Compile-time checks that GlassmailAPI satisfies DecisionAIIpcAPI, HabitLearningIpcAPI, and FolderCrudIpcAPI
const _decisionApiCheck: DecisionAIIpcAPI = api
void _decisionApiCheck
const _habitApiCheck: HabitLearningIpcAPI = api
void _habitApiCheck
const _folderCrudApiCheck: FolderCrudIpcAPI = api
void _folderCrudApiCheck
contextBridge.exposeInMainWorld('glassmail', api)
