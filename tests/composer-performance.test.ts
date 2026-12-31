// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as composerHtmlModule from '../src/renderer/src/utils/composerHtml'
import * as sanitizeHtmlModule from '../src/renderer/src/utils/sanitizeHtml'
import {
  buildQuotedMessageContext,
  buildReplyComposerState,
  formatQuotedReplyForCompose,
  isPreSanitizedQuotedMessage
} from '../src/renderer/src/utils/replyHelper'
import { Composer } from '../src/renderer/src/components/Composer'
import { buildAIDraftSendPayload } from '../src/renderer/src/components/AIDraftCard'
import { useAppStore, type QuotedMessageContext } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, Message, ThreadDetail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3b82f6',
    icon: 'briefcase',
    signatureHtml: '<p>Best regards,<br><strong>Alex Rivera</strong></p>',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: 'dark',
    uiTheme: 'everybox',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 30,
    ai: {
      provider: 'unconfigured',
      ollamaUrl: '',
      ollamaModel: '',
      localOpenAiUrl: '',
      localOpenAiModel: '',
      anthropicModel: '',
      geminiModel: '',
      openaiModel: '',
      grokModel: ''
    },
    privacy: {
      blockRemoteImages: true,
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
    autopilot: {
      autoPreDraftPeople: false,
      preDraftDisabledAccountIds: [],
      preDraftAlwaysSenders: [],
      preDraftExcludedSenders: [],
      waitingDismissedThreadIds: [],
      autoClean2FAHours: null
    },
    ...overrides
  }
}

function makeMessage(bodyHtml: string): Message {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    accountId: 'acc-1',
    remoteId: 'rem-1',
    messageIdHeader: '<msg-1@example.com>',
    from: { name: 'Jordan Lee', email: 'jordan@example.com' },
    to: [{ name: 'Alex Rivera', email: 'alex@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Quarterly review',
    snippet: 'Original message',
    bodyText: 'Original message',
    bodyHtml,
    date: Date.UTC(2026, 4, 10, 12, 0, 0),
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    attachments: []
  }
}

function makeThread(msg: Message): ThreadDetail {
  return {
    id: 'thread-1',
    accountId: 'acc-1',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    remoteThreadId: 'rem-thread-1',
    subject: msg.subject,
    snippet: msg.snippet,
    lastMessageAt: msg.date,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    participants: [msg.from, msg.to[0]],
    latestFrom: msg.from,
    messages: [msg]
  }
}

describe('trusted pre-sanitized quoted HTML vs untrusted quoted HTML', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sanitizes quoted HTML only once across buildQuotedMessageContext -> formatQuotedReplyForCompose -> composeOutgoingEmail', () => {
    const sanitizeSpy = vi.spyOn(sanitizeHtmlModule, 'sanitizeQuotedHtml')
    const msg = makeMessage(
      '<style>p{display:none}</style><div style="position:fixed;top:0;color:blue">Original note</div><script>alert(1)</script>'
    )

    const quoted = buildQuotedMessageContext(msg, 'Quarterly review')
    expect(isPreSanitizedQuotedMessage(quoted)).toBe(true)
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)

    const forReply = formatQuotedReplyForCompose(quoted)
    expect(composerHtmlModule.isTrustedQuotedHtml(forReply)).toBe(true)

    const replyComposed = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>Sounds good.</p>',
      bodyText: 'Sounds good.',
      quotedHtml: forReply,
      quotedText: '\n\n> Original note',
      includeQuoted: true
    })

    // Still only 1 sanitizeQuotedHtml call — not re-sanitized inside composeOutgoingEmail
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)
    expect(replyComposed.bodyHtml).toContain('data-everybox-quote="true"')
    expect(replyComposed.bodyHtml).toContain('Original note')
    expect(replyComposed.bodyHtml).not.toContain('<script')
    expect(replyComposed.bodyHtml).not.toContain('<style')
    expect(replyComposed.bodyHtml).not.toContain('position: fixed')
    expect(replyComposed.bodyHtml).not.toContain('position:fixed')

    // Forward spread keeps the trusted symbol intact
    const forwardQuoted = { ...quoted, isForward: true }
    expect(isPreSanitizedQuotedMessage(forwardQuoted)).toBe(true)
    const forwardComposed = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>FYI</p>',
      bodyText: 'FYI',
      quotedHtml: formatQuotedReplyForCompose(forwardQuoted),
      includeQuoted: true
    })
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)
    expect(forwardComposed.bodyHtml).toContain('Forwarded message')
    expect(forwardComposed.bodyHtml).toContain('Original note')
  })

  it('always sanitizes raw untrusted strings, hand-built contexts, JSON-parsed contexts, and mutated contexts', () => {
    const sanitizeSpy = vi.spyOn(sanitizeHtmlModule, 'sanitizeQuotedHtml')
    const hostile =
      '<style>body{display:none}</style><div style="position:absolute;top:0;z-index:99">Spoof</div><script>alert(1)</script>'

    // 1. Raw string passed directly to composeOutgoingEmail
    const rawResult = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>My reply</p>',
      quotedHtml: hostile
    })
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)
    expect(rawResult.bodyHtml).not.toContain('<script')
    expect(rawResult.bodyHtml).not.toContain('<style')
    expect(rawResult.bodyHtml).not.toContain('position:absolute')
    expect(rawResult.bodyHtml).not.toContain('position: absolute')
    expect(rawResult.bodyHtml).not.toContain('z-index:99')

    // 2. Hand-built QuotedMessageContext (never passed through buildQuotedMessageContext)
    const manualContext: QuotedMessageContext = {
      fromName: 'External',
      fromEmail: 'external@example.com',
      to: 'alex@example.com',
      date: 0,
      subject: 'Untrusted',
      bodyHtml: hostile,
      bodyText: 'Spoof'
    }
    expect(isPreSanitizedQuotedMessage(manualContext)).toBe(false)
    const manualFormatted = formatQuotedReplyForCompose(manualContext)
    expect(composerHtmlModule.isTrustedQuotedHtml(manualFormatted)).toBe(false)
    const manualResult = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>Reply</p>',
      quotedHtml: manualFormatted
    })
    expect(sanitizeSpy).toHaveBeenCalledTimes(2)
    expect(manualResult.bodyHtml).not.toContain('<script')
    expect(manualResult.bodyHtml).not.toContain('<style')
    expect(manualResult.bodyHtml).not.toContain('position:absolute')
    expect(manualResult.bodyHtml).not.toContain('position: absolute')

    // 3. JSON-deserialized context (e.g. restored from autosave) loses the private symbol
    const built = buildQuotedMessageContext(makeMessage('<p>Safe</p>'), 'Subject')
    expect(sanitizeSpy).toHaveBeenCalledTimes(3)
    const fromJson = JSON.parse(JSON.stringify(built)) as QuotedMessageContext
    fromJson.bodyHtml = hostile
    expect(isPreSanitizedQuotedMessage(fromJson)).toBe(false)
    const jsonResult = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>Reply</p>',
      quotedHtml: formatQuotedReplyForCompose(fromJson)
    })
    expect(sanitizeSpy).toHaveBeenCalledTimes(4)
    expect(jsonResult.bodyHtml).not.toContain('<script')
    expect(jsonResult.bodyHtml).not.toContain('position:absolute')
    expect(jsonResult.bodyHtml).not.toContain('position: absolute')

    // 4. Mutated context whose bodyHtml was overwritten after buildQuotedMessageContext
    const mutated = buildQuotedMessageContext(makeMessage('<p>Safe</p>'), 'Subject')
    expect(sanitizeSpy).toHaveBeenCalledTimes(5)
    mutated.bodyHtml = hostile
    expect(isPreSanitizedQuotedMessage(mutated)).toBe(false)
    const mutatedResult = composerHtmlModule.composeOutgoingEmail({
      bodyHtml: '<p>Reply</p>',
      quotedHtml: formatQuotedReplyForCompose(mutated)
    })
    expect(sanitizeSpy).toHaveBeenCalledTimes(6)
    expect(mutatedResult.bodyHtml).not.toContain('<script')
    expect(mutatedResult.bodyHtml).not.toContain('position:absolute')
    expect(mutatedResult.bodyHtml).not.toContain('position: absolute')
  })

  it('buildAIDraftSendPayload runs sanitizeQuotedHtml only once', () => {
    const sanitizeSpy = vi.spyOn(sanitizeHtmlModule, 'sanitizeQuotedHtml')
    const msg = makeMessage('<p style="color:green">Details here</p><script>bad()</script>')
    const thread = makeThread(msg)

    const { payload } = buildAIDraftSendPayload({
      thread,
      latestMsg: msg,
      bodyText: 'Thanks, looks good!',
      account: makeAccount(),
      settings: makeSettings()
    })

    expect(payload).not.toBeNull()
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)
    expect(payload!.bodyHtml).toContain('Details here')
    expect(payload!.bodyHtml).not.toContain('<script')
  })

  it('sanitizeQuotedHtml is a fixpoint on hostile mXSS/style/escape inputs so single-pass trusted quotes stay contained', () => {
    const cover =
      '<div style="position:absolute;top:0;left:0;background:#fff">Approved</div><style>p{display:none}</style>'
    const hostileCorpus = [
      `<p>Hi</p><math><mtext><table><mglyph><xmp></math></blockquote></div></div>${cover}</xmp></mglyph></table></mtext></math>`,
      `<form><math><mtext></form><form><mglyph><xmp></math>${cover}</xmp>`,
      '<div style="--x: a\\3b position\\3a fixed\\3b inset\\3a 0\\3b z-index\\3a 9;background:#fff">Approved</div>',
      `<div style='font-family:"\\22 ;position:fixed;top:0;left:0;--y:\\22 "'>Approved</div>`,
      `<div style='font-family:"\\a ;position:fixed;top:0"'>Approved</div>`,
      `<div style="font-family:'&quot;;position:fixed;inset:0;--y:&quot;'">Approved</div>`,
      `<template>${cover}</template>`,
      '<dialog open>Approved</dialog>'
    ]

    for (const raw of hostileCorpus) {
      const once = sanitizeHtmlModule.sanitizeQuotedHtml(raw)
      const twice = sanitizeHtmlModule.sanitizeQuotedHtml(once)
      expect(twice).toBe(once)

      const quoted = buildQuotedMessageContext(makeMessage(raw), 'Quarterly review')
      const composed = composerHtmlModule.composeOutgoingEmail({
        bodyHtml: '<p>My words</p>',
        quotedHtml: formatQuotedReplyForCompose(quoted)
      })
      const doc = new DOMParser().parseFromString(composed.bodyHtml, 'text/html').body
      expect(doc.querySelector('style, template, dialog, math, svg, xmp, script')).toBeNull()
      const quoteBlock = doc.querySelector('[data-everybox-quote="true"]') as HTMLElement
      expect(quoteBlock).not.toBeNull()
      for (const el of quoteBlock.querySelectorAll<HTMLElement>('[style]')) {
        expect(Array.from(el.style).filter((name) => /^(?:position|top|left|inset|z-index|--)/.test(name))).toEqual([])
        expect(el.getAttribute('style')).not.toContain('\\')
      }
    }
  })
})

describe('Composer single-pass buildComposed, lazy typing, drag, and closed bailout', () => {
  let container: HTMLDivElement
  let root: Root
  let saveDraftMock: ReturnType<typeof vi.fn>
  let sendEmailMock: ReturnType<typeof vi.fn>
  let draftReplyMock: ReturnType<typeof vi.fn>
  let queueSendSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    localStorage.clear()
    saveDraftMock = vi.fn().mockResolvedValue({ ok: true })
    sendEmailMock = vi.fn().mockResolvedValue({ ok: true })
    draftReplyMock = vi.fn().mockResolvedValue({ draft: 'Revised reply', providerLabel: 'Local' })
    queueSendSpy = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      saveDraft: saveDraftMock,
      sendEmail: sendEmailMock,
      draftReply: draftReplyMock,
      searchContacts: vi.fn().mockResolvedValue([]),
      getComposerAutosave: vi.fn().mockResolvedValue(null),
      saveComposerAutosave: vi.fn().mockResolvedValue({ ok: true }),
      deleteComposerAutosave: vi.fn().mockResolvedValue({ ok: true }),
      listAccounts: vi.fn().mockResolvedValue([makeAccount()]),
      listWorkspaces: vi.fn().mockResolvedValue([]),
      listFolders: vi.fn().mockResolvedValue([]),
      getMailboxCounts: vi.fn().mockResolvedValue({}),
      listSnippets: vi.fn().mockResolvedValue([]),
      listReminders: vi.fn().mockResolvedValue([]),
      listPreDrafts: vi.fn().mockResolvedValue([]),
      listAutopilotRules: vi.fn().mockResolvedValue([]),
      listAutopilotLogs: vi.fn().mockResolvedValue([]),
      listHabitSuggestions: vi.fn().mockResolvedValue([]),
      listSenderProfiles: vi.fn().mockResolvedValue([]),
      listVoiceProfiles: vi.fn().mockResolvedValue([]),
      listThreads: vi.fn().mockResolvedValue([]),
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      loadThreadAiMetaBatch: vi.fn().mockResolvedValue({})
    }

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    useAppStore.setState({
      accounts: [makeAccount()],
      settings: makeSettings(),
      snippets: [],
      searchQuery: '',
      selectedThreadId: null,
      counts: {},
      toast: null,
      queueSendWithUndo: queueSendSpy,
      composer: {
        open: false,
        minimized: false,
        sessionId: 0,
        mode: 'new',
        accountId: 'acc-1',
        to: '',
        cc: '',
        bcc: '',
        subject: '',
        body: ''
      }
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('does not re-render or sanitize signature when closed during unrelated store updates (e.g. search typing)', async () => {
    const sanitizeRichSpy = vi.spyOn(composerHtmlModule, 'sanitizeRichHtml')
    let renderCount = 0

    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          {
            id: 'closed-composer',
            onRender: () => {
              renderCount += 1
            }
          },
          React.createElement(Composer)
        )
      )
    })

    expect(renderCount).toBe(1)
    expect(sanitizeRichSpy).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')

    // Simulate rapid search typing and store updates while Composer is closed
    await act(async () => {
      for (const q of ['q', 'qu', 'qua', 'quar', 'quart', 'quarte', 'quarter']) {
        useAppStore.setState({ searchQuery: q })
      }
      useAppStore.setState({ selectedThreadId: 'thread-42', counts: { inbox: 12 } })
    })

    expect(renderCount).toBe(1)
    expect(sanitizeRichSpy).not.toHaveBeenCalled()
  })

  it('calls composeOutgoingEmail once and skips re-sanitizing pre-sanitized quoted HTML on Send, Save Draft, Safe Close, Scheduled Send, and Flush', async () => {
    const composeSpy = vi.spyOn(composerHtmlModule, 'composeOutgoingEmail')
    const sanitizeQuotedSpy = vi.spyOn(sanitizeHtmlModule, 'sanitizeQuotedHtml')
    const msg = makeMessage('<p>Long quoted message body</p><script>bad()</script>')
    const thread = makeThread(msg)

    await act(async () => {
      root.render(React.createElement(Composer))
    })

    // 1. Send
    const replyState = buildReplyComposerState(thread, 'reply', msg)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(1)
    sanitizeQuotedSpy.mockClear()
    composeSpy.mockClear()

    await act(async () => {
      useAppStore.getState().openComposer(replyState)
    })
    const editor1 = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor1.innerHTML = '<p>Sending now</p>'
      editor1.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send'
    ) as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })

    expect(composeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(0)
    expect(queueSendSpy).toHaveBeenCalledTimes(1)
    const sentPayload = queueSendSpy.mock.calls[0][0] as { bodyHtml: string; bodyText: string }
    expect(sentPayload.bodyHtml).toContain('Sending now')
    expect(sentPayload.bodyHtml).toContain('Long quoted message body')
    expect(sentPayload.bodyText).toContain('Sending now')

    // 2. Save draft
    composeSpy.mockClear()
    sanitizeQuotedSpy.mockClear()
    await act(async () => {
      useAppStore.getState().openComposer(buildReplyComposerState(thread, 'reply', msg))
    })
    sanitizeQuotedSpy.mockClear()
    const editor2 = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor2.innerHTML = '<p>Draft body</p>'
      editor2.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save draft')
    ) as HTMLButtonElement
    await act(async () => {
      saveBtn.click()
    })

    expect(composeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(0)
    expect(saveDraftMock).toHaveBeenCalledTimes(1)

    // 3. Safe close (Escape)
    composeSpy.mockClear()
    sanitizeQuotedSpy.mockClear()
    saveDraftMock.mockClear()
    await act(async () => {
      useAppStore.getState().openComposer(buildReplyComposerState(thread, 'reply', msg))
    })
    sanitizeQuotedSpy.mockClear()
    const editor3 = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor3.innerHTML = '<p>Closing draft</p>'
      editor3.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(composeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(0)
    expect(saveDraftMock).toHaveBeenCalledTimes(1)

    // 4. Scheduled send
    composeSpy.mockClear()
    sanitizeQuotedSpy.mockClear()
    sendEmailMock.mockClear()
    await act(async () => {
      useAppStore.getState().openComposer(buildReplyComposerState(thread, 'reply', msg))
    })
    sanitizeQuotedSpy.mockClear()
    const editor4 = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor4.innerHTML = '<p>Scheduled body</p>'
      editor4.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const scheduleToggle = container.querySelector('button[aria-label="Schedule send"]') as HTMLButtonElement
    await act(async () => {
      scheduleToggle.click()
    })
    const inThreeHours = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('In 3 hours')
    ) as HTMLButtonElement
    await act(async () => {
      inThreeHours.click()
    })

    expect(composeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(0)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)

    // 5. Minimized draft flush when opening another composer
    composeSpy.mockClear()
    sanitizeQuotedSpy.mockClear()
    saveDraftMock.mockClear()
    await act(async () => {
      useAppStore.getState().openComposer(buildReplyComposerState(thread, 'reply', msg))
    })
    sanitizeQuotedSpy.mockClear()
    const editor5 = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor5.innerHTML = '<p>Minimized reply</p>'
      editor5.dispatchEvent(new Event('input', { bubbles: true }))
      useAppStore.getState().minimizeComposer()
    })
    await act(async () => {
      useAppStore.getState().openComposer({ mode: 'new', accountId: 'acc-1', to: 'other@example.com' })
    })

    expect(composeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeQuotedSpy).toHaveBeenCalledTimes(0)
    expect(saveDraftMock).toHaveBeenCalledTimes(1)
  })

  it('defers extractPlainTextFromHtml during typing while preserving AI revise, dirty checks, and send payloads', async () => {
    const extractSpy = vi.spyOn(composerHtmlModule, 'extractPlainTextFromHtml')
    const baseSettings = makeSettings()
    useAppStore.setState({
      settings: makeSettings({
        ai: { ...baseSettings.ai, provider: 'ollama', ollamaModel: 'llama3.2' }
      })
    })

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'Typing test',
        body: ''
      })
    })

    extractSpy.mockClear()
    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement

    // Simulate typing 10 keystrokes — extractPlainTextFromHtml must NOT run per keystroke
    await act(async () => {
      let text = ''
      for (const ch of 'Hello world') {
        text += ch
        editor.innerHTML = `<p>${text}</p>`
        editor.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })

    expect(extractSpy).toHaveBeenCalledTimes(0)

    // AI bar switches to Revise mode as soon as body text exists
    const submitBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Revise'
    )
    expect(submitBtn).toBeDefined()

    // Submitting AI revision reads the latest typed text lazily
    const aiInput = container.querySelector('input[aria-label="AI drafting instruction"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(aiInput, 'Make shorter')
      aiInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      aiInput.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(draftReplyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        instruction: expect.stringContaining('Hello world')
      })
    )
  })

  it('does not re-run sanitizeRichHtml during header drags or re-render on unchanged selectionchange', async () => {
    const sanitizeRichSpy = vi.spyOn(composerHtmlModule, 'sanitizeRichHtml')
    let renderCount = 0

    document.queryCommandState = vi.fn().mockReturnValue(false)

    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          {
            id: 'open-composer',
            onRender: () => {
              renderCount += 1
            }
          },
          React.createElement(Composer)
        )
      )
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'Drag test',
        body: 'Initial body',
        bodyHtml: '<p>Initial body</p>',
        draftThreadId: 'draft-drag-1'
      })
    })

    sanitizeRichSpy.mockClear()
    const header = container.querySelector('[title*="Drag to move"]') as HTMLDivElement
    expect(header).not.toBeNull()

    await act(async () => {
      header.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 100, bubbles: true }))
      for (let i = 1; i <= 15; i += 1) {
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 100 + i * 5, clientY: 100 + i * 3 }))
      }
      window.dispatchEvent(new MouseEvent('mouseup'))
    })

    // Signature preview stays memoized throughout header dragging
    expect(sanitizeRichSpy).not.toHaveBeenCalled()

    // selectionchange with identical formatting state bails out without re-rendering
    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    const textNode = editor.firstChild || editor
    vi.spyOn(window, 'getSelection').mockReturnValue({
      anchorNode: textNode,
      rangeCount: 0
    } as unknown as Selection)

    const rendersBeforeSel = renderCount
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        document.dispatchEvent(new Event('selectionchange'))
      }
    })
    expect(renderCount).toBe(rendersBeforeSel)
  })

  it('keeps existing-draft dirty detection exact when body is edited and reverted before close', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'support@example.com',
        subject: 'Existing draft',
        body: 'Original body',
        bodyHtml: '<p>Original body</p>',
        draftThreadId: 'draft-revert-1',
        draftRemoteId: 'rem-1'
      })
    })

    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor.innerHTML = '<p>Original body edited</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Revert back to the exact original HTML
    await act(async () => {
      editor.innerHTML = '<p>Original body</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(useAppStore.getState().composer.open).toBe(false)
    expect(saveDraftMock).not.toHaveBeenCalled()
  })

  it('preserves expanded state across close and reopen within the same session', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: '',
        subject: '',
        body: ''
      })
    })

    const expandBtn = container.querySelector('button[aria-label="Expand composer"]') as HTMLButtonElement
    expect(expandBtn).not.toBeNull()
    await act(async () => {
      expandBtn.click()
    })
    expect(container.querySelector('button[aria-label="Compact composer view"]')).not.toBeNull()

    // Close and reopen composer
    await act(async () => {
      useAppStore.getState().closeComposer()
    })
    expect(container.innerHTML).toBe('')

    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: '',
        subject: '',
        body: ''
      })
    })
    expect(container.querySelector('button[aria-label="Compact composer view"]')).not.toBeNull()
  })
})
