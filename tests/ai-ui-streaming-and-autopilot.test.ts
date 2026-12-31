import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import type {
  AIStreamEvent,
  AISettings,
  AppSettings,
  AssistantResponse,
  AutopilotLogEntry,
  AutopilotRule,
  AutopilotRulePreviewResult,
  ThreadDetail,
  ThreadPreDraft,
  ThreadSummary,
  VoiceProfile
} from '../src/shared/types'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: { isSupported: () => false }
}))

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

import { completeAI } from '../src/main/ai/provider'
import { resetPreDraftRetryState, runAutopilotPass } from '../src/main/ai/autopilot'
import { GlassmailDB } from '../src/main/db/database'
import type { SecretStore } from '../src/main/security/secrets'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { AssistantView, extractStreamingSummaryPreview } from '../src/renderer/src/components/AssistantView'
import { AIDraftCard } from '../src/renderer/src/components/AIDraftCard'
import { AISetupCard } from '../src/renderer/src/components/AISetupCard'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { AutopilotView } from '../src/renderer/src/components/AutopilotView'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'

function makeBaseAiSettings(overrides: Partial<AISettings> = {}): AISettings {
  return {
    provider: 'ollama',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2',
    lmStudioUrl: 'http://127.0.0.1:1234',
    lmStudioModel: 'local-model',
    anthropicModel: 'claude-sonnet-5-6',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    grokModel: 'grok-3-mini',
    responseLanguage: 'auto',
    decision: {
      enabled: true,
      provider: 'auto',
      autoDraftMinConfidence: 0.8
    },
    ...overrides
  }
}

function makeAppSettings(aiOverrides: Partial<AISettings> = {}): AppSettings {
  return {
    theme: 'dark',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 15,
    ai: makeBaseAiSettings(aiOverrides),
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
    }
  }
}

function makeThreadSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: 'thread-1',
    accountId: 'acc-1',
    accountName: 'Work',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    subject: 'Quarterly review',
    snippet: 'Can we meet Thursday?',
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    lastMessageAt: Date.now() - 60_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people',
    hasAttachments: false,
    ...overrides
  }
}

function makeThreadDetail(overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const summary = makeThreadSummary(overrides)
  return {
    ...summary,
    messages: [
      {
        id: 'msg-1',
        threadId: summary.id,
        accountId: summary.accountId,
        remoteId: 'remote-1',
        from: summary.latestFrom,
        to: [{ name: 'Alex', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: summary.snippet,
        bodyText: 'Hi Alex, can we meet Thursday at 2pm to review the Q3 plan?',
        date: summary.lastMessageAt,
        isRead: summary.isRead,
        isStarred: summary.isStarred,
        isSent: false,
        isDraft: false,
        hasAttachments: false,
        attachments: [],
        folderRole: 'inbox',
        folderName: 'Inbox',
        category: 'people',
        trackingBlockedCount: 0
      }
    ],
    ...overrides
  }
}

describe('Step 4/4 AI UI streaming, Autopilot preview/edit, Assistant memory/actions & graceful degradation', () => {
  let dom: JSDOM
  let container: HTMLDivElement
  let root: Root
  let streamListeners: Set<(ev: AIStreamEvent) => void>

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/'
    })
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: dom.window.HTMLInputElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
      configurable: true,
      writable: true
    })
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => clearTimeout(id),
      configurable: true,
      writable: true
    })
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn()
    streamListeners = new Set()
    container = dom.window.document.getElementById('root') as HTMLDivElement
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    vi.restoreAllMocks()
    dom.window.close()
  })

  it('extractStreamingSummaryPreview extracts readable summary text from partial JSON streams', () => {
    expect(extractStreamingSummaryPreview('{"summary": "You have 3 urgent')).toBe('You have 3 urgent')
    expect(extractStreamingSummaryPreview('{"summary": "Line 1\\nLine 2", "cards": []}')).toBe('Line 1\nLine 2')
    expect(extractStreamingSummaryPreview('Plain text stream')).toBe('Plain text stream')
  })

  it('AssistantView streams tokens, renders structured error card with Retry/Settings, failover badge, multi-turn history, calendar/draft actions, undoable trash, and tracks Archive all N', async () => {
    let resolveAsk!: (res: AssistantResponse) => void
    const askAssistant = vi.fn().mockImplementation(
      () =>
        new Promise<AssistantResponse>((resolve) => {
          resolveAsk = resolve
        })
    )
    const createCalendarEvent = vi.fn().mockResolvedValue({ ok: true, id: 'ev-1' })
    const openSettings = vi.fn()
    const openComposer = vi.fn()
    const archiveThreads = vi.fn().mockResolvedValue(undefined)
    const trashThreads = vi.fn().mockResolvedValue(undefined)
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    const showToast = vi.fn()

    ;(dom.window as unknown as { glassmail: unknown }).glassmail = {
      askAssistant,
      createCalendarEvent,
      moveThreads: vi.fn().mockResolvedValue({ ok: true }),
      saveAutopilotRule: vi.fn().mockResolvedValue({}),
      onAIStream: (cb: (ev: AIStreamEvent) => void) => {
        streamListeners.add(cb)
        return () => streamListeners.delete(cb)
      }
    }

    useAppStore.setState({
      settings: makeAppSettings({ provider: 'codex-cli', backgroundProvider: undefined }),
      accounts: [
        {
          id: 'acc-1',
          provider: 'gmail',
          name: 'Work',
          email: 'alex@example.com',
          color: '#3b82f6',
          signatureHtml: '',
          isEnabled: true,
          calendarEnabled: true,
          syncStatus: 'idle'
        }
      ],
      activeAccountIds: [],
      activeMailbox: 'inbox',
      assistantDraftPrompt: null,
      assistantDraftAskedAbout: null,
      openSettings,
      openComposer,
      archiveThreads,
      trashThreads,
      refreshAll,
      showToast
    })

    await act(async () => {
      root.render(React.createElement(AssistantView))
    })

    // 1. Agent CLI without background provider shows one-line status banner
    expect(container.querySelector('[data-testid="agent-cli-status-banner"]')?.textContent).toContain(
      'Codex CLI runs on demand only'
    )

    // 2. Click a starter prompt button and emit streaming tokens
    const starterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('What needs me today?')
    ) as HTMLButtonElement
    await act(async () => {
      starterBtn.click()
    })

    const reqId = askAssistant.mock.calls[0][4] as string
    expect(reqId).toMatch(/^assistant-/)

    await act(async () => {
      for (const cb of streamListeners) {
        cb({
          requestId: reqId,
          kind: 'assistant',
          delta: '{"summary": "Checking your inbox',
          accumulated: '{"summary": "Checking your inbox'
        })
      }
    })
    expect(container.querySelector('[data-testid="assistant-streaming-preview"]')?.textContent).toContain(
      'Checking your inbox'
    )

    // 3. Resolve with structured error -> verify error card + Retry + Open AI Settings
    await act(async () => {
      resolveAsk({
        ok: false,
        error: 'Local Ollama server timed out.',
        retryable: true,
        summary: '',
        counts: { needsYou: 0, worthALook: 0, updates: 0 },
        dateRange: '',
        cards: [],
        followUps: [],
        providerLabel: 'AI Error (ollama)'
      })
    })
    const errCard = container.querySelector('[data-testid="assistant-error-card"]')
    expect(errCard?.textContent).toContain('Local Ollama server timed out.')

    const settingsBtn = Array.from(errCard!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open AI Settings')
    ) as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    expect(openSettings).toHaveBeenCalledWith('ai')

    // 4. Retry succeeds with cloud failover badge + calendar/draft/trash actions + updates bundle
    const retryBtn = Array.from(errCard!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry')
    ) as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
    })

    await act(async () => {
      resolveAsk({
        ok: true,
        summary: 'You have a meeting request and 2 promos.',
        counts: { needsYou: 1, worthALook: 0, updates: 2 },
        dateRange: 'Today',
        cards: [
          {
            threadId: 'u-1',
            accountId: 'acc-1',
            senderName: 'Newsletter',
            senderEmail: 'news@example.com',
            subject: 'Weekly digest',
            date: Date.now(),
            bucket: 'updates',
            badge: 'Update',
            reason: 'Newsletter'
          },
          {
            threadId: 'u-2',
            accountId: 'acc-1',
            senderName: 'Deals',
            senderEmail: 'deals@example.com',
            subject: 'Sale today',
            date: Date.now(),
            bucket: 'updates',
            badge: 'Update',
            reason: 'Promo'
          }
        ],
        actions: [
          {
            id: 'act-cal',
            type: 'create_calendar_event',
            label: 'Schedule Q3 Sync',
            description: 'Thursday 2pm',
            event: {
              title: 'Q3 Sync',
              startAt: Date.now() + 3600_000,
              endAt: Date.now() + 7200_000,
              allDay: false,
              location: 'Room A'
            }
          },
          {
            id: 'act-draft',
            type: 'draft_reply',
            label: 'Reply to Jordan',
            description: 'Confirm Thursday',
            threadId: 'thread-1',
            accountId: 'acc-1',
            to: 'jordan@example.com',
            subject: 'Quarterly review',
            instruction: 'Confirm 2pm',
            draftBody: 'Hi Jordan, Thursday at 2pm works great.'
          },
          {
            id: 'act-trash',
            type: 'trash_threads',
            label: 'Trash promos',
            description: 'Move 1 promo to Trash',
            threadIds: ['u-2'],
            preview: [{ threadId: 'u-2', from: 'deals@example.com', subject: 'Sale today' }]
          }
        ],
        followUps: ['Archive those'],
        providerLabel: 'OpenAI (gpt-4.1-mini)',
        usedCloudFailover: true
      })
    })

    // Cloud failover badge visible
    expect(container.querySelector('[data-testid="cloud-failover-badge"]')?.textContent).toContain('Cloud failover')

    // Click Add to Calendar
    const calBtn = container.querySelector('[data-testid="assistant-calendar-event-card"] button') as HTMLButtonElement
    await act(async () => {
      calBtn.click()
    })
    expect(createCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc-1', title: 'Q3 Sync', location: 'Room A' })
    )

    // Click Open Draft in Composer
    const draftBtn = container.querySelector('[data-testid="assistant-draft-reply-card"] button') as HTMLButtonElement
    await act(async () => {
      draftBtn.click()
    })
    expect(openComposer).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'jordan@example.com',
        subject: 'Re: Quarterly review',
        body: 'Hi Jordan, Thursday at 2pm works great.'
      })
    )

    // Click Run on trash_threads -> routes through undoable store trashThreads
    const runTrashBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Run') as HTMLButtonElement
    await act(async () => {
      runTrashBtn.click()
    })
    expect(trashThreads).toHaveBeenCalledWith(['u-2'])

    // Click Archive all 2 -> calls archiveThreads and marks completed
    const archiveAllBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Archive all 2')
    ) as HTMLButtonElement
    await act(async () => {
      archiveAllBtn.click()
    })
    expect(archiveThreads).toHaveBeenCalledWith(['u-1', 'u-2'])
    expect(container.querySelector('[data-testid="assistant-updates-archived-badge"]')?.textContent).toContain(
      'Archived 2'
    )

    // 5. Follow-up turn sends prior turn in history
    const followUpBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Archive those')
    ) as HTMLButtonElement
    await act(async () => {
      followUpBtn.click()
    })
    const lastCall = askAssistant.mock.calls[askAssistant.mock.calls.length - 1]
    expect(lastCall[0]).toBe('Archive those')
    expect(lastCall[3]).toEqual([
      expect.objectContaining({
        question: 'What needs me today?',
        answer: 'You have a meeting request and 2 promos.'
      })
    ])
  })

  it('AIDraftCard renders streaming text, structured error card with Retry/Settings, and cloud failover badge', async () => {
    const thread = makeThreadDetail()
    const onRegenerate = vi.fn()
    const onOpenAISettings = vi.fn()
    const baseProps = {
      thread,
      latestMsg: thread.messages[0],
      settings: makeAppSettings(),
      preDraft: null as ThreadPreDraft | null,
      loading: true,
      streamingText: 'Hi Jordan,\nThursday at 2pm works',
      error: null as { message: string; retryable?: boolean } | null,
      body: '',
      onBodyChange: vi.fn(),
      voiceProfiles: [],
      onSelectVoice: vi.fn(),
      onSend: vi.fn(),
      onOpenInComposer: vi.fn(),
      onRegenerate,
      onDismiss: vi.fn(),
      onOpenAISettings,
      onToggleAlwaysAutoDraft: vi.fn(),
      onExcludeSender: vi.fn()
    }

    await act(async () => {
      root.render(React.createElement(AIDraftCard, baseProps))
    })
    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')?.textContent).toContain(
      'Thursday at 2pm works'
    )

    // Error state
    await act(async () => {
      root.render(
        React.createElement(AIDraftCard, {
          ...baseProps,
          loading: false,
          streamingText: '',
          error: { message: 'Connection refused by local AI server.', retryable: true }
        })
      )
    })
    const errCard = container.querySelector('[data-testid="ai-draft-error-card"]')
    expect(errCard?.textContent).toContain('Connection refused by local AI server.')
    const retryBtn = Array.from(errCard!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry')
    ) as HTMLButtonElement
    const settingsBtn = Array.from(errCard!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open AI Settings')
    ) as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
      settingsBtn.click()
    })
    expect(onRegenerate).toHaveBeenCalledTimes(1)
    expect(onOpenAISettings).toHaveBeenCalledTimes(1)

    // Completed with cloud failover badge
    await act(async () => {
      root.render(
        React.createElement(AIDraftCard, {
          ...baseProps,
          loading: false,
          error: null,
          body: 'Hi Jordan, sounds good!',
          preDraft: {
            threadId: thread.id,
            accountId: thread.accountId,
            subject: 'Re: Quarterly review',
            body: 'Hi Jordan, sounds good!',
            providerLabel: 'OpenAI (gpt-4.1-mini)',
            usedCloudFailover: true,
            createdAt: Date.now()
          }
        })
      )
    })
    expect(container.querySelector('[data-testid="cloud-failover-badge"]')?.textContent).toContain('Cloud failover')
  })

  it('ThreadReader hides AI Draft and Summarize while AI is unconfigured, and compact AISetupCard renders local AI auto-detect', async () => {
    const thread = makeThreadDetail()
    const generatePreDraft = vi.fn()
    ;(dom.window as unknown as { glassmail: unknown }).glassmail = {
      generatePreDraft,
      onAIStream: () => () => {}
    }
    useAppStore.setState({
      settings: makeAppSettings({ provider: 'unconfigured' }),
      accounts: [
        {
          id: 'acc-1',
          provider: 'gmail',
          name: 'Work',
          email: 'alex@example.com',
          color: '#3b82f6',
          signatureHtml: '',
          isEnabled: true,
          calendarEnabled: true,
          syncStatus: 'idle'
        }
      ],
      selectedThread: thread,
      selectedThreadId: thread.id,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: []
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    const draftBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Draft Reply with AI')
    )
    const summarizeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Summarize')
    )
    expect(draftBtn).toBeUndefined()
    expect(summarizeBtn).toBeUndefined()
    expect(generatePreDraft).not.toHaveBeenCalled()

    await act(async () => {
      root.render(React.createElement(AISetupCard, { compact: true }))
    })
    expect(container.textContent).toContain('Private AI is not set up yet')
    expect(container.textContent).toContain('Auto-detect local AI')
  })

  it('AutopilotView shows Review & Preview Matches with heuristic fallback notice, supports inline rule editing, compound-action Undo, and 1-click voice sample preview', async () => {
    const compiledRule: Omit<AutopilotRule, 'id' | 'runCount' | 'lastRunAt' | 'createdAt'> = {
      name: 'Archive invoices',
      prompt: 'Archive invoices from billing@example.com',
      enabled: true,
      conditions: { fromContains: 'billing@example.com', subjectContains: 'Invoice' },
      actions: [{ type: 'archive' }]
    }
    const previewResult: AutopilotRulePreviewResult = {
      scannedCount: 10,
      matchedCount: 2,
      matches: [
        {
          threadId: 't-10',
          subject: 'Invoice #1042',
          fromName: 'Billing',
          fromEmail: 'billing@example.com',
          lastMessageAt: Date.now(),
          actions: [{ type: 'archive' }]
        }
      ],
      skippedBySafetyCount: 0
    }
    const existingRule: AutopilotRule = {
      id: 'rule-1',
      name: 'Old receipts rule',
      prompt: 'Move receipts',
      enabled: true,
      conditions: { subjectContains: 'Receipt' },
      actions: [{ type: 'archive' }],
      runCount: 3,
      createdAt: Date.now() - 86400_000
    }
    const voiceProfile: VoiceProfile = {
      id: 'vp-1',
      kind: 'personal',
      name: 'Personal',
      description: 'Relaxed, warm tone',
      accountIds: [],
      styleSummary: 'Short, friendly sentences.',
      sampleCount: 12,
      updatedAt: Date.now()
    }
    const compoundLog: AutopilotLogEntry = {
      id: 'log-1',
      ruleId: 'rule-1',
      ruleName: 'Old receipts rule',
      threadId: 't-55',
      threadSubject: 'Your receipt',
      actionSummary: 'Archived & marked read',
      actionType: 'markRead',
      undoAction: null,
      undoActions: ['restoreInbox', 'markUnread'],
      createdAt: Date.now()
    }

    const compileAutopilotRule = vi.fn().mockResolvedValue({ rule: compiledRule, usedAI: false })
    const previewAutopilotRule = vi.fn().mockResolvedValue(previewResult)
    const saveAutopilotRule = vi.fn().mockResolvedValue({ ...compiledRule, id: 'rule-new', runCount: 0, createdAt: Date.now() })
    const updateAutopilotRule = vi.fn().mockResolvedValue({ ok: true, rule: { ...existingRule, name: 'Updated receipts' } })
    const previewVoiceSample = vi.fn().mockResolvedValue({
      sample: 'Hey! Sounds great, let us catch up Friday.',
      providerLabel: 'Ollama (llama3.2)'
    })
    const undoAutopilotLog = vi.fn().mockResolvedValue(undefined)
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    const showToast = vi.fn()

    ;(dom.window as unknown as { glassmail: unknown }).glassmail = {
      compileAutopilotRule,
      previewAutopilotRule,
      saveAutopilotRule,
      updateAutopilotRule,
      previewVoiceSample
    }

    useAppStore.setState({
      settings: makeAppSettings(),
      accounts: [],
      threads: [],
      folders: [],
      preDrafts: [],
      autopilotRules: [existingRule],
      autopilotLogs: [compoundLog],
      habitSuggestions: [],
      senderProfiles: [],
      voiceProfiles: [voiceProfile],
      undoAutopilotLog,
      refreshAll,
      showToast
    })

    await act(async () => {
      root.render(React.createElement(AutopilotView))
    })

    // 1. Click a starter rule prompt -> opens Review & Preview Matches without saving immediately
    const starterRuleBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Archive 2FA sign-in codes after 24 hours')
    ) as HTMLButtonElement
    await act(async () => {
      starterRuleBtn.click()
    })

    expect(compileAutopilotRule).toHaveBeenCalledTimes(1)
    expect(previewAutopilotRule).toHaveBeenCalledTimes(1)
    expect(saveAutopilotRule).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="autopilot-rule-review-card"]')?.textContent).toContain(
      'Matched 2 of 10 inbox emails'
    )
    expect(container.querySelector('[data-testid="autopilot-heuristic-fallback-notice"]')?.textContent).toContain(
      'keyword matching'
    )

    // Confirm Enable Rule
    const enableBtn = Array.from(
      container.querySelectorAll('[data-testid="autopilot-rule-review-card"] button')
    ).find((b) => b.textContent?.includes('Enable Rule')) as HTMLButtonElement
    await act(async () => {
      enableBtn.click()
    })
    expect(saveAutopilotRule).toHaveBeenCalledTimes(1)

    // 2. Inline edit existing rule
    const editBtn = container.querySelector('button[aria-label="Edit rule Old receipts rule"]') as HTMLButtonElement
    await act(async () => {
      editBtn.click()
    })
    const editor = container.querySelector('[data-testid="autopilot-rule-inline-editor"]')!
    expect(editor).toBeTruthy()
    const nameInput = editor.querySelector('input') as HTMLInputElement
    const reactPropsKey = Object.keys(nameInput).find((k) => k.startsWith('__reactProps$'))!
    await act(async () => {
      ;(nameInput as unknown as Record<string, { onChange: (e: { target: { value: string } }) => void }>)[
        reactPropsKey
      ].onChange({ target: { value: 'Updated receipts' } })
    })
    const saveEditBtn = Array.from(editor.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save Changes')
    ) as HTMLButtonElement
    await act(async () => {
      saveEditBtn.click()
    })
    expect(updateAutopilotRule).toHaveBeenCalledWith(
      'rule-1',
      expect.objectContaining({ name: 'Updated receipts' })
    )

    // 3. Compound-action Undo button visible and wired
    const undoBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Undo'
    ) as HTMLButtonElement
    expect(undoBtn).toBeTruthy()
    await act(async () => {
      undoBtn.click()
    })
    expect(undoAutopilotLog).toHaveBeenCalledWith('log-1', false)

    // 4. 1-click Test voice on sample email
    const voiceBtn = container.querySelector('[data-testid="voice-preview-btn"]') as HTMLButtonElement
    await act(async () => {
      voiceBtn.click()
    })
    expect(previewVoiceSample).toHaveBeenCalledWith({ voice: voiceProfile })
    expect(container.querySelector('[data-testid="voice-preview-result"]')?.textContent).toContain(
      'Hey! Sounds great, let us catch up Friday.'
    )
  })

  it('TodayBrief skips getWaitingOnYou(..., true) when AI is unconfigured or CLI-only without background provider, and shows status banner', async () => {
    const getWaitingOnYou = vi.fn().mockResolvedValue([
      { thread: makeThreadSummary(), reason: 'Needs reply', aiVerified: false }
    ])
    ;(dom.window as unknown as { glassmail: unknown }).glassmail = {
      getWaitingOnYou
    }

    useAppStore.setState({
      settings: makeAppSettings({ provider: 'codex-cli', backgroundProvider: undefined }),
      accounts: [
        {
          id: 'acc-1',
          provider: 'gmail',
          name: 'Work',
          email: 'alex@example.com',
          color: '#3b82f6',
          signatureHtml: '',
          isEnabled: true,
          calendarEnabled: true,
          syncStatus: 'idle'
        }
      ],
      activeAccountIds: [],
      counts: { inbox: 1, people: 1, updates: 0 },
      threads: [makeThreadSummary()],
      todayEvents: [],
      pendingDeletedCalendarEventIds: []
    })

    await act(async () => {
      root.render(React.createElement(TodayBrief))
    })

    expect(getWaitingOnYou).toHaveBeenCalledTimes(1)
    expect(getWaitingOnYou).toHaveBeenCalledWith(undefined, false)
    expect(container.querySelector('[data-testid="agent-cli-status-banner"]')?.textContent).toContain(
      'Codex CLI runs on demand only'
    )
  })

  it('completeAI sets usedCloudFailover=true when failing over from local AI to a configured cloud background provider', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('127.0.0.1:11434')) {
        return new Response('server busy', { status: 503 })
      }
      if (String(url).includes('api.openai.com')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Fallback response' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await completeAI(
      { system: 'test', prompt: 'hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'ollama', backgroundProvider: 'openai' }),
      { get: (k: string) => (k === 'ai_key:openai' ? 'sk-test-key' : null) }
    )
    expect(res.text).toBe('Fallback response')
    expect(res.usedCloudFailover).toBe(true)
  }, 15_000)

  it('background Autopilot pre-draft failover persists usedCloudFailover in SQLite and renders Cloud failover badge in AIDraftCard', async () => {
    resetPreDraftRetryState()
    const tempDir = mkdtempSync(join(tmpdir(), 'everybox-failover-predraft-'))
    const db = new GlassmailDB(tempDir)
    try {
      const accountId = 'acc-failover'
      db.upsertAccount({
        id: accountId,
        provider: 'gmail',
        name: 'Work',
        email: 'alex@example.com',
        color: '#3b82f6',
        signatureHtml: '',
        isEnabled: true,
        calendarEnabled: true,
        syncStatus: 'idle'
      })
      const baseSettings = db.getSettings()
      db.saveSettings({
        ...baseSettings,
        ai: makeBaseAiSettings({ provider: 'ollama', backgroundProvider: 'openai' }),
        autopilot: {
          autoPreDraftPeople: true,
          preDraftDisabledAccountIds: [],
          preDraftAlwaysSenders: ['jordan@example.com'],
          preDraftExcludedSenders: [],
          waitingDismissedThreadIds: [],
          autoClean2FAHours: null
        }
      })

      const threadId = `${accountId}|thread-failover`
      const now = Date.now()
      db.upsertMessageAndThread(
        {
          id: 'msg-failover-1',
          threadId,
          accountId,
          remoteId: 'remote-failover-1',
          from: { name: 'Jordan Lee', email: 'jordan@example.com' },
          to: [{ name: 'Alex', email: 'alex@example.com' }],
          cc: [],
          bcc: [],
          subject: 'Thursday sync',
          snippet: 'Can we meet Thursday afternoon?',
          bodyText: 'Hi Alex, can we meet Thursday afternoon?',
          date: now - 5 * 60_000,
          isRead: false,
          isStarred: false,
          isSent: false,
          isDraft: false,
          hasAttachments: false,
          attachments: [],
          folderRole: 'inbox',
          folderName: 'Inbox',
          category: 'people',
          trackingBlockedCount: 0
        },
        'remote-thread-failover'
      )

      const fetchMock = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('127.0.0.1:11434')) {
          return new Response('ollama unavailable', { status: 503 })
        }
        if (String(url).includes('api.openai.com')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'Hi Jordan, Thursday afternoon works great!' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        throw new Error(`Unexpected URL: ${url}`)
      })
      vi.stubGlobal('fetch', fetchMock)

      const fakeSecrets = {
        get: (k: string) => (k === 'ai_key:openai' ? 'sk-test-key' : null),
        has: (k: string) => k === 'ai_key:openai'
      } as unknown as SecretStore

      const passRes = await runAutopilotPass(db, fakeSecrets, () => {})
      expect(passRes.actionsTaken).toBeGreaterThanOrEqual(1)

      const stored = db.getPreDraft(threadId)
      expect(stored).not.toBeNull()
      expect(stored?.usedCloudFailover).toBe(true)
      expect(stored?.body).toContain('Thursday afternoon works great')

      const listed = db.listPreDrafts().find((p) => p.threadId === threadId)
      expect(listed?.usedCloudFailover).toBe(true)

      const detail = db.getThreadDetail(threadId)!
      await act(async () => {
        root.render(
          React.createElement(AIDraftCard, {
            thread: detail,
            latestMsg: detail.messages[0],
            settings: db.getSettings(),
            preDraft: stored,
            loading: false,
            body: stored!.body,
            onBodyChange: vi.fn(),
            voiceProfiles: [],
            onSelectVoice: vi.fn(),
            onSend: vi.fn(),
            onOpenInComposer: vi.fn(),
            onRegenerate: vi.fn(),
            onDismiss: vi.fn(),
            onToggleAlwaysAutoDraft: vi.fn(),
            onExcludeSender: vi.fn()
          })
        )
      })
      expect(container.querySelector('[data-testid="cloud-failover-badge"]')?.textContent).toContain('Cloud failover')
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // ignore Windows locked temp SQLite file cleanup
      }
    }
  }, 15_000)

  it('AssistantView keeps Archive all N completion pinned to the original turn when an earlier failed turn is retried', async () => {
    const responses: AssistantResponse[] = [
      // Turn 0 fails
      {
        ok: false,
        error: 'Temporary timeout',
        retryable: true,
        summary: '',
        counts: { needsYou: 0, worthALook: 0, updates: 0 },
        dateRange: '',
        cards: [],
        followUps: [],
        providerLabel: 'AI Error (ollama)'
      },
      // Turn 1 has 2 updates
      {
        ok: true,
        summary: 'Here are 2 updates.',
        counts: { needsYou: 0, worthALook: 0, updates: 2 },
        dateRange: 'Today',
        cards: [
          {
            threadId: 'u-a',
            accountId: 'acc-1',
            senderName: 'News A',
            senderEmail: 'a@example.com',
            subject: 'Digest A',
            date: Date.now(),
            bucket: 'updates',
            badge: 'Update',
            reason: 'Newsletter'
          },
          {
            threadId: 'u-b',
            accountId: 'acc-1',
            senderName: 'News B',
            senderEmail: 'b@example.com',
            subject: 'Digest B',
            date: Date.now(),
            bucket: 'updates',
            badge: 'Update',
            reason: 'Newsletter'
          }
        ],
        followUps: [],
        providerLabel: 'Ollama (llama3.2)'
      },
      // Retry of Turn 0 returns 1 new update
      {
        ok: true,
        summary: 'Retried answer with 1 update.',
        counts: { needsYou: 0, worthALook: 0, updates: 1 },
        dateRange: 'Today',
        cards: [
          {
            threadId: 'u-c',
            accountId: 'acc-1',
            senderName: 'News C',
            senderEmail: 'c@example.com',
            subject: 'Digest C',
            date: Date.now(),
            bucket: 'updates',
            badge: 'Update',
            reason: 'Newsletter'
          }
        ],
        followUps: [],
        providerLabel: 'Ollama (llama3.2)'
      }
    ]
    const askAssistant = vi.fn().mockImplementation(async () => responses.shift()!)
    const archiveThreads = vi.fn().mockResolvedValue(undefined)

    ;(dom.window as unknown as { glassmail: unknown }).glassmail = {
      askAssistant,
      onAIStream: () => () => {}
    }

    useAppStore.setState({
      settings: makeAppSettings(),
      accounts: [],
      activeAccountIds: [],
      activeMailbox: 'inbox',
      assistantDraftPrompt: null,
      assistantDraftAskedAbout: null,
      archiveThreads
    })

    await act(async () => {
      root.render(React.createElement(AssistantView))
    })

    // Trigger Turn 0 (fails) via starter button
    const starterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('What needs me today?')
    ) as HTMLButtonElement
    await act(async () => {
      starterBtn.click()
    })
    expect(container.querySelector('[data-testid="assistant-error-card"]')).not.toBeNull()

    // Trigger Turn 1 via input + submit
    const input = container.querySelector('input') as HTMLInputElement
    const reactPropsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'))!
    await act(async () => {
      ;(input as unknown as Record<string, { onChange: (e: { target: { value: string } }) => void }>)[
        reactPropsKey
      ].onChange({ target: { value: 'Show updates' } })
    })
    const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })

    // Archive Turn 1's updates
    const archive2Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Archive all 2')
    ) as HTMLButtonElement
    await act(async () => {
      archive2Btn.click()
    })
    expect(archiveThreads).toHaveBeenCalledWith(['u-a', 'u-b'])
    expect(container.querySelector('[data-testid="assistant-updates-archived-badge"]')?.textContent).toContain(
      'Archived 2'
    )

    // Retry Turn 0 -> Turn 1 shifts to index 0, retried Turn 0 lands at index 1
    const retryBtn = Array.from(container.querySelectorAll('[data-testid="assistant-error-card"] button')).find((b) =>
      b.textContent?.includes('Retry')
    ) as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
    })

    // Turn 1 must STILL show Archived 2, and retried turn must show its own un-archived Archive all 1 button
    const archivedBadges = Array.from(container.querySelectorAll('[data-testid="assistant-updates-archived-badge"]'))
    expect(archivedBadges).toHaveLength(1)
    expect(archivedBadges[0].textContent).toContain('Archived 2')

    const archive1Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Archive all 1')
    )
    expect(archive1Btn).toBeDefined()
  })
})
