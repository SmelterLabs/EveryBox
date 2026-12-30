// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stripTrackingPixels } from '../packages/shared/src/classifier'
import { dismissSearchPill, parseNaturalLanguageSearch } from '../packages/shared/src/search-parser'
import type {
  Account,
  AppSettings,
  ParsedSearchQuery,
  Reminder,
  ScheduledEmail,
  ThreadDetail,
  ThreadSummary,
  Workspace
} from '../packages/shared/src/types'
import {
  formatSnoozeLabel,
  getCustomSnoozeTime,
  getDefaultSnoozePresets,
  getLaterTodayTime,
  getNextWeekTime,
  getThisWeekendTime,
  getTomorrowMorningTime
} from '../src/renderer/src/utils/snoozeTime'
import { resolveDefaultSendingAccountId, useAppStore } from '../src/renderer/src/store/useAppStore'

function makeAccount(id: string, email: string, name = id): Account {
  return {
    id,
    provider: 'imap',
    name,
    email,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  }
}

function makeThread(overrides: Partial<ThreadSummary> & { id: string }): ThreadSummary {
  return {
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountEmail: 'alex@example.com',
    subject: `Subject ${overrides.id}`,
    snippet: 'Snippet',
    participants: [{ name: 'Sender', email: 'sender@example.com' }],
    lastMessageAt: 1_700_000_000_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Sender', email: 'sender@example.com' },
    ...overrides
  }
}

function makeDetail(t: ThreadSummary): ThreadDetail {
  return { ...t, messages: [] }
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: 'dark',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 60,
    ai: {
      provider: 'unconfigured',
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: '',
      lmStudioUrl: 'http://127.0.0.1:1234',
      lmStudioModel: '',
      anthropicModel: '',
      geminiModel: '',
      openaiModel: '',
      responseLanguage: 'auto'
    },
    privacy: {
      blockRemoteImages: false,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: false,
      allowMutations: false,
      hiddenAccountIds: [],
      hiddenFolders: [],
      hiddenSenders: []
    },
    ...overrides
  }
}

function installGlassmailMock(overrides: Record<string, unknown> = {}) {
  const api = {
    listAccounts: vi.fn(async () => useAppStore.getState().accounts),
    listWorkspaces: vi.fn(async () => useAppStore.getState().workspaces),
    listFolders: vi.fn(async () => useAppStore.getState().folders),
    getMailboxCounts: vi.fn(async () => ({})),
    listSnippets: vi.fn(async () => []),
    listReminders: vi.fn(async () => useAppStore.getState().reminders),
    listPreDrafts: vi.fn(async () => []),
    listAutopilotRules: vi.fn(async () => []),
    listAutopilotLogs: vi.fn(async () => []),
    listHabitSuggestions: vi.fn(async () => []),
    listSenderProfiles: vi.fn(async () => []),
    listVoiceProfiles: vi.fn(async () => []),
    listThreads: vi.fn(async () => useAppStore.getState().threads),
    listCalendarEvents: vi.fn(async () => []),
    listSubscriptions: vi.fn(async () => []),
    listScheduledEmails: vi.fn(async () => useAppStore.getState().scheduledEmails),
    getThread: vi.fn(async (id: string) => {
      const found = useAppStore.getState().threads.find((t) => t.id === id)
      return found ? makeDetail(found) : null
    }),
    getThreadAiMeta: vi.fn(async () => null),
    getThreadAiMetaBatch: vi.fn(async () => ({})),
    setRead: vi.fn(async () => ({ ok: true })),
    setStarred: vi.fn(async () => ({ ok: true })),
    moveThreads: vi.fn(async () => ({ ok: true })),
    moveThreadsToAccount: vi.fn(async (ids: string[]) => ({
      ok: true,
      movedThreads: ids.length,
      movedMessages: ids.length
    })),
    snoozeThreads: vi.fn(async () => ({ ok: true })),
    createReminder: vi.fn(async () => ({ ok: true })),
    completeReminder: vi.fn(async () => ({ ok: true })),
    deleteReminder: vi.fn(async () => ({ ok: true })),
    cancelScheduledEmail: vi.fn(async () => ({ ok: true })),
    saveDraft: vi.fn(async () => ({ ok: true, draftId: 'draft-remote-1' })),
    sendEmail: vi.fn(async () => ({ ok: true })),
    saveSettings: vi.fn(async () => ({ ok: true })),
    searchMail: vi.fn(async (query: string) => ({
      parsed: parseNaturalLanguageSearch(query),
      threads: [] as ThreadSummary[]
    })),
    ...overrides
  }
  ;(window as unknown as { glassmail: typeof api }).glassmail = api
  return api
}

function resetStore() {
  useAppStore.setState({
    settings: makeSettings(),
    accounts: [makeAccount('acc-1', 'one@example.com', 'One'), makeAccount('acc-2', 'two@example.com', 'Two')],
    workspaces: [],
    folders: [],
    activeAccountIds: [],
    activeWorkspaceId: 'ws-all',
    activeView: 'mail',
    activeMailbox: 'inbox',
    activeCategory: 'all',
    activeFolderName: null,
    threads: [],
    visibleThreadIds: [],
    selectedThreadId: null,
    selectedThread: null,
    inboxHomeRequested: false,
    selectionIsAutoDefault: false,
    checkedThreadIds: [],
    lastCheckedThreadId: null,
    searchQuery: '',
    parsedSearch: null,
    searchIncludeTrash: false,
    searchScopeAccountId: null,
    scheduledEmails: [],
    reminders: [],
    toast: null,
    undoStack: [],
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
    }
  })
}

describe('snoozeTime utilities', () => {
  it('computes tomorrow morning at 9:00 AM local rather than +24h', () => {
    const now = new Date(2026, 4, 10, 16, 45, 30) // May 10, 2026 4:45:30 PM
    const target = new Date(getTomorrowMorningTime(now))
    expect(target.getFullYear()).toBe(2026)
    expect(target.getMonth()).toBe(4)
    expect(target.getDate()).toBe(11)
    expect(target.getHours()).toBe(9)
    expect(target.getMinutes()).toBe(0)
    expect(target.getSeconds()).toBe(0)
  })

  it('computes later today (+3h) and falls back to tomorrow 9 AM when crossing midnight', () => {
    const morning = new Date(2026, 4, 10, 10, 15, 42)
    const later = new Date(getLaterTodayTime(morning))
    expect(later.getDate()).toBe(10)
    expect(later.getHours()).toBe(13)
    expect(later.getMinutes()).toBe(15)
    expect(later.getSeconds()).toBe(0)

    const lateNight = new Date(2026, 4, 10, 22, 30, 0)
    const fallback = new Date(getLaterTodayTime(lateNight))
    expect(fallback.getDate()).toBe(11)
    expect(fallback.getHours()).toBe(9)
    expect(fallback.getMinutes()).toBe(0)
  })

  it('computes next week as next Monday 9:00 AM local', () => {
    const wed = new Date(2026, 4, 13, 14, 0) // Wednesday May 13, 2026
    const nextMon = new Date(getNextWeekTime(wed))
    expect(nextMon.getDay()).toBe(1)
    expect(nextMon.getDate()).toBe(18)
    expect(nextMon.getHours()).toBe(9)

    // Already Monday -> advances 7 days to following Monday
    const mon = new Date(2026, 4, 11, 8, 0) // Monday May 11, 2026
    const followingMon = new Date(getNextWeekTime(mon))
    expect(followingMon.getDay()).toBe(1)
    expect(followingMon.getDate()).toBe(18)
  })

  it('computes weekend, custom timestamp validation, and default presets', () => {
    const thu = new Date(2026, 4, 14, 10, 0)
    const sat = new Date(getThisWeekendTime(thu))
    expect(sat.getDay()).toBe(6)
    expect(sat.getDate()).toBe(16)
    expect(sat.getHours()).toBe(9)

    const custom = getCustomSnoozeTime('2026-06-20', '14:30')
    expect(custom).not.toBeNull()
    const customDate = new Date(custom!)
    expect(customDate.getFullYear()).toBe(2026)
    expect(customDate.getMonth()).toBe(5)
    expect(customDate.getDate()).toBe(20)
    expect(customDate.getHours()).toBe(14)
    expect(customDate.getMinutes()).toBe(30)

    expect(getCustomSnoozeTime('2026-02-31', '09:00')).toBeNull()
    expect(getCustomSnoozeTime('invalid', '09:00')).toBeNull()

    const presets = getDefaultSnoozePresets(thu)
    expect(presets.map((p) => p.id)).toEqual(['later_today', 'tomorrow_morning', 'next_week'])
    expect(formatSnoozeLabel(getTomorrowMorningTime(thu), thu)).toMatch(/^Tomorrow, /)
  })
})

describe('natural-language search parser & pill dismissal', () => {
  it('does not treat bare "zip", "doc", or "today" in ordinary phrases as filters', () => {
    const zipQuery = parseNaturalLanguageSearch('what is your zip code')
    expect(zipQuery.hasAttachment).toBeUndefined()
    expect(zipQuery.attachmentType).toBeUndefined()
    expect(zipQuery.textQuery).toBe('what is your zip code')

    const docQuery = parseNaturalLanguageSearch('doc appointment reminder')
    expect(docQuery.hasAttachment).toBeUndefined()
    expect(docQuery.attachmentType).toBeUndefined()
    expect(docQuery.textQuery).toBe('doc appointment reminder')

    const usaToday = parseNaturalLanguageSearch('USA Today newsletter')
    expect(usaToday.afterDate).toBeUndefined()
    expect(usaToday.pills).toHaveLength(0)
    expect(usaToday.textQuery).toBe('USA Today newsletter')

    const meetingToday = parseNaturalLanguageSearch('meeting today at noon')
    expect(meetingToday.afterDate).toBeUndefined()
    expect(meetingToday.textQuery).toBe('meeting today at noon')
  })

  it('still parses explicit file contexts for zip/doc and explicit temporal forms for today', () => {
    expect(parseNaturalLanguageSearch('archive.zip from maya')).toMatchObject({
      hasAttachment: true,
      attachmentType: 'zip',
      from: 'maya'
    })
    expect(parseNaturalLanguageSearch('zip file from alex')).toMatchObject({
      hasAttachment: true,
      attachmentType: 'zip',
      from: 'alex'
    })
    expect(parseNaturalLanguageSearch('report.doc')).toMatchObject({
      hasAttachment: true,
      attachmentType: 'doc'
    })
    expect(parseNaturalLanguageSearch('doc attachment')).toMatchObject({
      hasAttachment: true,
      attachmentType: 'doc'
    })
    expect(parseNaturalLanguageSearch('docx from maya')).toMatchObject({
      hasAttachment: true,
      attachmentType: 'doc',
      from: 'maya'
    })

    for (const q of ['today', 'from today', 'emails today', 'date:today', 'from:maya today', 'unread today']) {
      const parsed = parseNaturalLanguageSearch(q)
      expect(parsed.afterDate, `expected afterDate for "${q}"`).toBeDefined()
      expect(parsed.pills.some((p) => p.key === 'date' && p.value === 'today')).toBe(true)
    }
  })

  it('dismisses an individual parsed pill back into literal query text without re-parsing it', () => {
    const raw = 'pdf from maya last week'
    const parsed = parseNaturalLanguageSearch(raw)
    const fromPill = parsed.pills.find((p) => p.key === 'from')!
    expect(fromPill).toBeDefined()

    const nextQuery = dismissSearchPill(raw, fromPill)
    expect(nextQuery).toBe('pdf "from maya" last week')

    const reparsed = parseNaturalLanguageSearch(nextQuery)
    expect(reparsed.from).toBeUndefined()
    expect(reparsed.attachmentType).toBe('pdf')
    expect(reparsed.afterDate).toBeDefined()
    expect(reparsed.textQuery).toBe('from maya')
    expect(reparsed.pills.some((p) => p.key === 'from')).toBe(false)
  })

  it('keeps special characters in a dismissed pill exactly as typed', () => {
    for (const sender of ['$&', "$'x", '$$', '(a+)+$', '[x', 'a\\b.*']) {
      const raw = `report from:${sender}`
      const pill = parseNaturalLanguageSearch(raw).pills.find((p) => p.key === 'from')!
      expect(dismissSearchPill(raw, pill)).toBe(`report "from:${sender}"`)
    }
  })
})

describe('stripTrackingPixels refinement', () => {
  it('keeps static CDN layout spacers without query strings or opaque segments and inline data URIs', () => {
    const html = [
      '<img src="https://cdn.example.com/spacer.gif" width="1" height="1">',
      '<img src="https://cdn.example.com/assets/images/line.png" width="1" height="1">',
      '<img src="https://cdn.example.com/divider.png" height="1">',
      '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="1" height="1">'
    ].join('')
    const res = stripTrackingPixels(html)
    expect(res.trackersBlocked).toBe(0)
    expect(res.html).toBe(html)
  })

  it('blocks role=presentation trackers, tokenized spacer paths, query-string spacers, opaque-path pixels, and width-only pixels', () => {
    const html = [
      '<img src="https://mail.shop.example/o/eyJ1IjoxMjN9" width="1" height="1" role="presentation">',
      '<img src="https://mail.shop.example/o/eyJ1IjoxMjN9/blank.gif" width="1" height="1">',
      '<img src="https://cdn.example.com/spacer.gif?t=1" width="1" height="1">',
      '<img src="https://cdn.example.com/decor.png" width="1" height="1" role="presentation">',
      '<img src="https://links.shop.com/o/eJyMkE1u" width="1" height="1">',
      '<img src="https://t.news.com/open?id=1" width="1">',
      '<img src="https://links.shop.com/o/eJyMkE1u" height="1">',
      '<img src="https://cdn.example.com/px.gif?id=99" width="1" height="1" role="presentation">',
      '<img src="https://pixel.example.com/o.gif">',
      '<img src="https://sendgrid.net/wf/open?upn=abc" width="1" height="1" role="presentation">',
      '<img src="https://example.com/b.gif" style="display:none">',
      '<img src="https://example.com/track/open.gif" width="1" height="1">',
      '<img src="https://example.com/img.gif?uid=42" width="1" height="1">',
      '<img src="https://example.com/photo.jpg" width="300" height="200">'
    ].join('')
    const res = stripTrackingPixels(html)
    expect(res.trackersBlocked).toBe(13)
    expect(res.html).toBe('<img src="https://example.com/photo.jpg" width="300" height="200">')
  })
})

describe('useAppStore undo, snooze, search debounce, and sending defaults', () => {
  beforeEach(() => {
    resetStore()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('preserves exact source folders on Undo for archiveThreads, trashThreads, and moveThreadsToFolder', async () => {
    const api = installGlassmailMock()
    const tCustom = makeThread({ id: 't-custom', folderRole: 'custom', folderName: 'Projects/Alpha' })
    const tArchive = makeThread({ id: 't-archive', folderRole: 'archive', folderName: 'Archive' })
    useAppStore.setState({ threads: [tCustom, tArchive], visibleThreadIds: ['t-custom', 't-archive'] })

    await useAppStore.getState().archiveThreads(['t-custom'])
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom'], 'archive', 'Archive')
    api.moveThreads.mockClear()

    await useAppStore.getState().performUndo()
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom'], 'custom', 'Projects/Alpha', true)

    // Multi-folder trash restores each thread to its respective original folder
    useAppStore.setState({ threads: [tCustom, tArchive], visibleThreadIds: ['t-custom', 't-archive'] })
    api.moveThreads.mockClear()
    await useAppStore.getState().trashThreads(['t-custom', 't-archive'])
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom', 't-archive'], 'trash', 'Trash')
    api.moveThreads.mockClear()

    await useAppStore.getState().performUndo()
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom'], 'custom', 'Projects/Alpha', true)
    expect(api.moveThreads).toHaveBeenCalledWith(['t-archive'], 'archive', 'Archive', true)

    // moveThreadsToFolder restores to original custom folder
    useAppStore.setState({ threads: [tCustom], visibleThreadIds: ['t-custom'] })
    api.moveThreads.mockClear()
    await useAppStore.getState().moveThreadsToFolder(['t-custom'], 'custom', 'Archive2026')
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom'], 'custom', 'Archive2026')
    api.moveThreads.mockClear()

    await useAppStore.getState().performUndo()
    expect(api.moveThreads).toHaveBeenCalledWith(['t-custom'], 'custom', 'Projects/Alpha', true)
  })

  it('supports Undo for markFolderRead, moveThreadsToAccount, completeReminder, deleteReminder, and cancelScheduledEmail', async () => {
    const t1 = makeThread({
      id: 't1',
      accountId: 'acc-1',
      folderRole: 'custom',
      folderName: 'Clients',
      subject: 'Proposal',
      lastMessageAt: 1_700_000_001_000,
      isRead: false
    })
    const rem: Reminder = {
      id: 'rem-1',
      accountId: 'acc-1',
      threadId: 't1',
      title: 'Follow up',
      dueAt: 1_800_000_000_000,
      createdAt: 1_700_000_000_000
    }
    const sched: ScheduledEmail = {
      id: 'sched-1',
      accountId: 'acc-2',
      to: ['recipient@example.com'],
      cc: ['cc@example.com'],
      bcc: [],
      subject: 'Scheduled note',
      bodyHtml: '<p>Hello</p>',
      bodyText: 'Hello',
      sendAt: 1_900_000_000_000,
      status: 'pending',
      replyToThreadId: 'acc-2|t9',
      replyToMessageId: '<asked@example.com>',
      attachments: [{ id: 'f1', filename: 'plan.pdf', mimeType: 'application/pdf', size: 3, localPath: 'plan.pdf' }]
    }

    const api = installGlassmailMock({
      listThreads: vi.fn(async (opts?: { accountIds?: string[] }) => {
        if (opts?.accountIds?.[0] === 'acc-2') {
          return [makeThread({ id: 't1-remapped', accountId: 'acc-2', subject: 'Proposal', lastMessageAt: 1_700_000_001_000 })]
        }
        return [t1]
      })
    })

    useAppStore.setState({ threads: [t1], reminders: [rem], scheduledEmails: [sched] })

    // 1. markFolderRead + Undo
    await useAppStore.getState().markFolderRead({ mailbox: 'inbox', label: 'Inbox' })
    expect(api.setRead).toHaveBeenCalledWith(['t1'], true)
    api.setRead.mockClear()
    await useAppStore.getState().performUndo()
    expect(api.setRead).toHaveBeenCalledWith(['t1'], false)

    // 2. moveThreadsToAccount + Undo (resolves remapped thread ID in destination account)
    await useAppStore.getState().moveThreadsToAccount(['t1'], 'acc-2', 'inbox', 'Inbox')
    expect(api.moveThreadsToAccount).toHaveBeenCalledWith(['t1'], 'acc-2', 'inbox', 'Inbox')
    api.moveThreadsToAccount.mockClear()
    await useAppStore.getState().performUndo()
    expect(api.moveThreadsToAccount).toHaveBeenCalledWith(['t1-remapped'], 'acc-1', 'custom', 'Clients')

    // 3. completeReminder + Undo
    await useAppStore.getState().completeReminder('rem-1')
    expect(api.completeReminder).toHaveBeenCalledWith('rem-1')
    await useAppStore.getState().performUndo()
    expect(api.createReminder).toHaveBeenCalledWith(expect.objectContaining({ title: 'Follow up', dueAt: rem.dueAt }))

    // 4. deleteReminder + Undo
    api.createReminder.mockClear()
    await useAppStore.getState().deleteReminder('rem-1')
    expect(api.deleteReminder).toHaveBeenCalledWith('rem-1')
    await useAppStore.getState().performUndo()
    expect(api.createReminder).toHaveBeenCalledWith(expect.objectContaining({ title: 'Follow up', dueAt: rem.dueAt }))

    // 5. cancelScheduledEmail -> saves draft, opens Composer, and Undo re-schedules & closes Composer
    // One that is already going out stays as it is, and nothing opens
    api.cancelScheduledEmail.mockResolvedValueOnce({ ok: false, error: 'This message is already being sent.' } as never)
    api.saveDraft.mockClear()
    await useAppStore.getState().cancelScheduledEmail('sched-1')
    expect(api.saveDraft).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toBe('This message is already being sent.')

    await useAppStore.getState().cancelScheduledEmail('sched-1')
    expect(api.cancelScheduledEmail).toHaveBeenCalledWith('sched-1')
    const kept = { replyToMessageId: '<asked@example.com>', attachments: sched.attachments }
    expect(api.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc-2', subject: 'Scheduled note', ...kept }))
    expect(useAppStore.getState().composer).toMatchObject(kept)
    expect(useAppStore.getState().composer.open).toBe(true)
    expect(useAppStore.getState().composer.subject).toBe('Scheduled note')
    expect(useAppStore.getState().composer.to).toBe('recipient@example.com')

    await useAppStore.getState().performUndo()
    expect(api.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc-2', subject: 'Scheduled note', scheduleAt: sched.sendAt, ...kept })
    )
    expect(useAppStore.getState().composer.open).toBe(false)
  })

  it('optimistically advances selectedThreadId when snoozing the active thread', async () => {
    const api = installGlassmailMock()
    const t1 = makeThread({ id: 't1' })
    const t2 = makeThread({ id: 't2' })
    const t3 = makeThread({ id: 't3' })
    useAppStore.setState({
      threads: [t1, t2, t3],
      visibleThreadIds: ['t1', 't2', 't3'],
      selectedThreadId: 't1',
      selectedThread: makeDetail(t1)
    })

    await useAppStore.getState().snoozeThreads(['t1'], 1_900_000_000_000, 'Tomorrow, 9:00 AM')
    expect(api.snoozeThreads).toHaveBeenCalledWith(['t1'], 1_900_000_000_000)
    expect(useAppStore.getState().selectedThreadId).toBe('t2')

    await useAppStore.getState().performUndo()
    expect(api.snoozeThreads).toHaveBeenCalledWith(['t1'], null)
  })

  it('resolves default sending account with workspace primary and configurable setting', async () => {
    const accounts = [
      makeAccount('acc-1', 'one@example.com'),
      makeAccount('acc-2', 'two@example.com'),
      makeAccount('acc-3', 'three@example.com')
    ]
    const workspaces: Workspace[] = [
      { id: 'ws-work', name: 'Work', accountIds: ['acc-2', 'acc-3'], color: '#10b981' }
    ]

    // Multi-account workspace prefers workspace primary account (acc-2), not accounts[0]
    expect(
      resolveDefaultSendingAccountId({
        activeAccountIds: ['acc-2', 'acc-3'],
        activeWorkspaceId: 'ws-work',
        workspaces,
        accounts,
        defaultSendingAccountId: 'acc-3'
      })
    ).toBe('acc-2')

    // All-accounts view uses configured defaultSendingAccountId
    expect(
      resolveDefaultSendingAccountId({
        activeAccountIds: [],
        activeWorkspaceId: 'ws-all',
        workspaces,
        accounts,
        defaultSendingAccountId: 'acc-3'
      })
    ).toBe('acc-3')

    // Soloed account wins over defaultSendingAccountId
    expect(
      resolveDefaultSendingAccountId({
        activeAccountIds: ['acc-1'],
        activeWorkspaceId: null,
        workspaces,
        accounts,
        defaultSendingAccountId: 'acc-3'
      })
    ).toBe('acc-1')

    // Store setDefaultSendingAccount persists and openComposer uses it
    const api = installGlassmailMock()
    useAppStore.setState({ accounts, workspaces, activeAccountIds: [], activeWorkspaceId: 'ws-all' })
    await useAppStore.getState().setDefaultSendingAccount('acc-3')
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ defaultSendingAccountId: 'acc-3' }))
    useAppStore.getState().openComposer()
    expect(useAppStore.getState().composer.accountId).toBe('acc-3')
  })

  it('debounces runSearch by 150ms and drops stale out-of-order IPC responses', async () => {
    vi.useFakeTimers()
    let resolveSlow!: (v: { parsed: ParsedSearchQuery; threads: ThreadSummary[] }) => void
    let resolveFast!: (v: { parsed: ParsedSearchQuery; threads: ThreadSummary[] }) => void
    const slowPromise = new Promise<{ parsed: ParsedSearchQuery; threads: ThreadSummary[] }>((r) => {
      resolveSlow = r
    })
    const fastPromise = new Promise<{ parsed: ParsedSearchQuery; threads: ThreadSummary[] }>((r) => {
      resolveFast = r
    })

    const api = installGlassmailMock({
      searchMail: vi.fn((q: string) => (q === 'alpha' ? slowPromise : fastPromise))
    })

    // Rapid typing coalesces into a single IPC call
    void useAppStore.getState().runSearch('a')
    void useAppStore.getState().runSearch('al')
    const p1 = useAppStore.getState().runSearch('alpha')
    await vi.advanceTimersByTimeAsync(150)
    expect(api.searchMail).toHaveBeenCalledTimes(1)
    expect(api.searchMail).toHaveBeenCalledWith('alpha', undefined, false)

    // Second search fires while first IPC is still in flight
    const p2 = useAppStore.getState().runSearch('beta')
    await vi.advanceTimersByTimeAsync(150)
    expect(api.searchMail).toHaveBeenCalledTimes(2)

    // Newer response arrives first
    const betaThread = makeThread({ id: 't-beta', subject: 'Beta result' })
    resolveFast({ parsed: parseNaturalLanguageSearch('beta'), threads: [betaThread] })
    await p2
    expect(useAppStore.getState().threads.map((t) => t.id)).toEqual(['t-beta'])

    // Stale response arrives later and must NOT overwrite newer results
    const alphaThread = makeThread({ id: 't-alpha', subject: 'Alpha stale' })
    resolveSlow({ parsed: parseNaturalLanguageSearch('alpha'), threads: [alphaThread] })
    await p1
    expect(useAppStore.getState().threads.map((t) => t.id)).toEqual(['t-beta'])
  })

  it('dismissSearchPill store action updates searchQuery and re-runs search immediately', async () => {
    const api = installGlassmailMock()
    useAppStore.setState({ searchQuery: 'pdf from maya' })
    await useAppStore.getState().dismissSearchPill({ key: 'from', value: 'maya' })
    expect(useAppStore.getState().searchQuery).toBe('pdf "from maya"')
    expect(api.searchMail).toHaveBeenCalledWith('pdf "from maya"', undefined, false)
  })

  it('defaults the detail pane to the top email on load and moves to the next top email on delete', async () => {
    const t1 = makeThread({ id: 't1', subject: 'First' })
    const t2 = makeThread({ id: 't2', subject: 'Second' })
    const t3 = makeThread({ id: 't3', subject: 'Third' })
    let serverThreads = [t1, t2, t3]
    installGlassmailMock({
      getSettings: vi.fn(async () => makeSettings({ uiTheme: 'everybox', accountSwitchBehavior: 'first-email' })),
      getAppVersion: vi.fn(async () => '0.3.0'),
      listThreads: vi.fn(async () => serverThreads),
      deleteThreadsPermanently: vi.fn(async () => ({ ok: true }))
    })

    // Launch defaults detail pane to top email (t1)
    await useAppStore.getState().bootstrap()
    expect(useAppStore.getState().selectedThreadId).toBe('t1')
    expect(useAppStore.getState().selectedThread?.id).toBe('t1')

    // Deleting top email immediately moves detail pane to next top email (t2)
    serverThreads = [t2, t3]
    await useAppStore.getState().trashThreads(['t1'])
    expect(useAppStore.getState().selectedThreadId).toBe('t2')
    expect(useAppStore.getState().selectedThread?.id).toBe('t2')

    // Deleting the new top email immediately moves to t3 (even without ThreadList re-pushing visibleThreadIds)
    serverThreads = [t3]
    await useAppStore.getState().trashThreads(['t2'])
    expect(useAppStore.getState().selectedThreadId).toBe('t3')
    expect(useAppStore.getState().selectedThread?.id).toBe('t3')

    // Deleting the final email clears detail selection without locking Inbox Home
    serverThreads = []
    await useAppStore.getState().trashThreads(['t3'])
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(useAppStore.getState().inboxHomeRequested).toBe(false)
  })

  it('aligns to sorted top row, respects explicit Inbox Home, and stays stable during background syncs', async () => {
    const t0 = makeThread({ id: 't0', subject: 'Brand new arrival', isRead: false })
    const t1 = makeThread({ id: 't1', subject: 'Top by date', isRead: false })
    const t2 = makeThread({ id: 't2', subject: 'Top by custom sort', isRead: false })
    let serverThreads = [t1, t2]
    installGlassmailMock({
      listThreads: vi.fn(async () => serverThreads)
    })

    await useAppStore.getState().refreshThreads()
    expect(useAppStore.getState().selectedThreadId).toBe('t1')

    // When list UI reports a custom sort order where t2 is visually first, initial auto-selection aligns to t2
    useAppStore.getState().setVisibleThreadIds(['t2', 't1'])
    await Promise.resolve()
    expect(useAppStore.getState().selectedThreadId).toBe('t2')

    // A new email arriving during a passive background sync must NOT jump away from the open email
    serverThreads = [t0, t1, t2]
    await useAppStore.getState().refreshTopics({ topics: ['threads'] })
    expect(useAppStore.getState().selectedThreadId).toBe('t2')

    // Explicitly going to Inbox Home stays on Inbox Home across passive background refreshes
    await useAppStore.getState().selectThread(null)
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    await useAppStore.getState().refreshTopics({ topics: ['threads'] })
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    // Clicking a mailbox or switching accounts defaults back to showing the top email
    await useAppStore.getState().setActiveMailbox('inbox')
    expect(useAppStore.getState().selectedThreadId).toBe('t0')
  })

  it('does not auto-select in single-pane Gmail mode unless Split Pane is enabled', async () => {
    const t1 = makeThread({ id: 't1' })
    installGlassmailMock({
      listThreads: vi.fn(async () => [t1])
    })
    window.localStorage.setItem('everybox:gmail:splitPane', '0')
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'gmail' }) })

    await useAppStore.getState().refreshThreads()
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    window.localStorage.setItem('everybox:gmail:splitPane', '1')
    await useAppStore.getState().refreshThreads()
    expect(useAppStore.getState().selectedThreadId).toBe('t1')
    window.localStorage.removeItem('everybox:gmail:splitPane')
  })

  it('returns after loading subscriptions without falling through to a wasted listThreads IPC', async () => {
    const subs = [
      {
        senderEmail: 'digest@news.example',
        senderName: 'Digest',
        accountId: 'acc-1',
        count: 3,
        latestAt: 1_700_000_000_000,
        unsubscribeUrl: 'https://news.example/unsub',
        threadIds: ['t1', 't2', 't3']
      }
    ]
    const api = installGlassmailMock({
      listSubscriptions: vi.fn(async () => subs)
    })
    useAppStore.setState({ activeMailbox: 'subscriptions', activeAccountIds: ['acc-1'] })

    await useAppStore.getState().refreshThreads()
    expect(api.listSubscriptions).toHaveBeenCalledWith(['acc-1'])
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(useAppStore.getState().subscriptions).toEqual(subs)
    expect(useAppStore.getState().subscriptionsLoading).toBe(false)
  })
})
