// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  composeOutgoingEmail,
  extractPlainTextFromHtml,
  isAccountSignatureEnabled,
  plainTextToRichHtml,
  sanitizeRichHtml,
  splitDraftHtml
} from '../src/renderer/src/utils/composerHtml'
import { Composer } from '../src/renderer/src/components/Composer'
import { buildAIDraftSendPayload } from '../src/renderer/src/components/AIDraftCard'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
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
    signatureHtml: '<p>Best regards,<br><strong>Alex Rivera</strong><br>Product Team</p>',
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

describe('composerHtml formatting preservation', () => {
  it('extractPlainTextFromHtml preserves paragraphs, line breaks, lists, and table cells', () => {
    const html =
      '<p>Hello,</p><p>Great. Two things:</p><ol><li>First item</li><li>Second item</li></ol><p>Thanks,<br>Alex</p>'
    const text = extractPlainTextFromHtml(html)
    expect(text).toBe('Hello,\n\nGreat. Two things:\n\n1. First item\n2. Second item\n\nThanks,\nAlex')

    const tableHtml = '<table><tbody><tr><td>Item</td><td>Price</td></tr><tr><td>Plan A</td><td>$20</td></tr></tbody></table>'
    const tableText = extractPlainTextFromHtml(tableHtml)
    expect(tableText).toContain('Item\tPrice')
    expect(tableText).toContain('Plan A\t$20')
    expect(tableText).not.toContain('ItemPrice')
  })

  it('extractPlainTextFromHtml preserves div lines and bullet lists', () => {
    const html = '<div>Line one</div><div><br></div><div>Line two</div><ul><li>Alpha</li><li>Beta</li></ul>'
    const text = extractPlainTextFromHtml(html)
    expect(text).toBe('Line one\n\nLine two\n- Alpha\n- Beta')
  })

  it('plainTextToRichHtml converts paragraphs, line breaks, bullets, emphasis, and links cleanly', () => {
    const text =
      'Hi team,\nHere is the **Q3 update** with *key milestones*:\n\n- Ship v2 composer\n- Verify https://example.com/docs\n- Email support@example.com\n\n1. Review notes\n2. Confirm timeline\n\nThanks,\nAlex'
    const html = plainTextToRichHtml(text)
    expect(html).toContain('<strong>Q3 update</strong>')
    expect(html).toContain('<em>key milestones</em>')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>Ship v2 composer</li>')
    expect(html).toContain('<ol>')
    expect(html).toContain('<li>Review notes</li>')
    expect(html).toContain('href="https://example.com/docs"')
    expect(html).toContain('href="mailto:support@example.com"')
    expect(html).not.toContain('**Q3 update**')
  })

  it('plainTextToRichHtml preserves CRLF paragraphs and single line breaks without markdown', () => {
    const text = 'Hi Taylor,\r\nFollowing up on yesterday.\r\n\r\nLet me know what you think.\r\n\r\nBest,\r\nAlex'
    const html = plainTextToRichHtml(text)
    expect(html).toBe(
      '<p>Hi Taylor,<br>Following up on yesterday.</p><p>Let me know what you think.</p><p>Best,<br>Alex</p>'
    )
  })

  it('sanitizeRichHtml preserves rich structure, safe inline span styles, tables, headings, code, and safe images', () => {
    const raw = [
      '<style>.x{color:red}</style><script>alert(1)</script>',
      '<div>Hello <span style="font-weight:bold;color:#1d4ed8;position:fixed;background-image:url(javascript:alert(1))">world</span></div>',
      '<h3>Summary</h3>',
      '<p><u>Underlined</u> and <s>struck</s> and <code>inline()</code></p>',
      '<pre>const x = 1;</pre>',
      '<hr>',
      '<ul><li>Item A</li></ul>',
      '<blockquote>Quoted</blockquote>',
      '<table><thead><tr><th>Col 1</th><th>Col 2</th></tr></thead><tbody><tr><td>A</td><td>B</td></tr></tbody></table>',
      '<img src="https://example.com/logo.png" alt="Logo" width="120">',
      '<img src="javascript:alert(1)" alt="Bad">'
    ].join('')

    const clean = sanitizeRichHtml(raw)
    expect(clean).not.toContain('alert(1)')
    expect(clean).not.toContain('position:fixed')
    expect(clean).not.toContain('background-image')
    expect(clean).toContain('<div>Hello <span style="font-weight:bold;color:#1d4ed8">world</span></div>')
    expect(clean).toContain('<h3>Summary</h3>')
    expect(clean).toContain('<u>Underlined</u>')
    expect(clean).toContain('<s>struck</s>')
    expect(clean).toContain('<code>inline()</code>')
    expect(clean).toContain('<pre>const x = 1;</pre>')
    expect(clean).toContain('<hr>')
    expect(clean).toContain('<ul><li>Item A</li></ul>')
    expect(clean).toContain('<blockquote>Quoted</blockquote>')
    expect(clean).toContain('<table><thead><tr><th>Col 1</th><th>Col 2</th></tr></thead><tbody><tr><td>A</td><td>B</td></tr></tbody></table>')
    expect(clean).toContain('<img src="https://example.com/logo.png" alt="Logo" width="120">')
    expect(clean).not.toContain('alt="Bad"')
  })

  it('splitDraftHtml and composeOutgoingEmail keep body, signature, and quote cleanly separated', () => {
    const composed = composeOutgoingEmail({
      bodyHtml: '<p>Hi Jordan,</p><p>Sounds great.</p>',
      signatureHtml: '<p>Best,<br><strong>Alex</strong></p>',
      signatureEnabled: true,
      quotedHtml: '<div>On Mon, Jordan wrote:<blockquote>Original note</blockquote></div>',
      quotedText: '\n\nOn Mon, Jordan wrote:\n> Original note',
      includeQuoted: true
    })

    expect(composed.bodyHtml).toContain('data-everybox-signature="true"')
    expect(composed.bodyHtml).toContain('data-everybox-quote="true"')

    const split = splitDraftHtml(composed.bodyHtml)
    expect(split.bodyHtml).toBe('<p>Hi Jordan,</p><p>Sounds great.</p>')
    expect(split.signatureHtml).toContain('<strong>Alex</strong>')
    expect(split.quotedHtml).toContain('Original note')
  })
})

describe('Composer draft formatting, round-trip, and signatures', () => {
  let container: HTMLDivElement
  let root: Root
  let saveDraftMock: ReturnType<typeof vi.fn>
  let queueSendSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    localStorage.clear()
    saveDraftMock = vi.fn().mockResolvedValue({ ok: true })
    queueSendSpy = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      saveDraft: saveDraftMock,
      sendEmail: vi.fn().mockResolvedValue({ ok: true }),
      searchContacts: vi.fn().mockResolvedValue([]),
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

  it('opens an Outlook/Gmail-style multi-paragraph and bullet draft without collapsing into a wall of text', async () => {
    const externalDraftHtml =
      '<div>Hi team,</div><div><br></div><div>Here are the next steps:</div><ul><li>Finalize budget</li><li>Share <a href="https://example.com/plan">the plan</a></li></ul><div><span style="font-weight:bold;color:#2563eb">Deadline:</span> Friday</div>'

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'Next steps',
        body: '',
        bodyHtml: externalDraftHtml,
        draftThreadId: 'draft-external-1'
      })
    })

    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    expect(editor.innerHTML).toContain('<div>Hi team,</div>')
    expect(editor.innerHTML).toContain('<div><br></div>')
    expect(editor.innerHTML).toContain('<ul><li>Finalize budget</li>')
    expect(editor.innerHTML).toContain('href="https://example.com/plan"')
    expect(editor.innerHTML).toContain('font-weight:bold;color:#2563eb')
  })

  it('round-trips draft save -> reopen -> send without duplicating signature or flattening quoted reply', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'Re: Launch checklist',
        body: '',
        replyToThreadId: 'thread-launch',
        quotedMessage: {
          fromName: 'Taylor Morgan',
          fromEmail: 'taylor@example.com',
          to: 'alex@example.com',
          date: Date.UTC(2026, 4, 1, 14, 0, 0),
          subject: 'Launch checklist',
          bodyHtml: '<p>Can you confirm the release date?</p>',
          bodyText: 'Can you confirm the release date?'
        }
      })
    })

    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor.innerHTML = '<p>Hi Taylor,</p><p>We are on track for Tuesday.</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Save draft
    const saveDraftBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save draft')
    ) as HTMLButtonElement
    await act(async () => {
      saveDraftBtn.click()
    })

    expect(saveDraftMock).toHaveBeenCalledTimes(1)
    const savedPayload = saveDraftMock.mock.calls[0][0] as { bodyHtml: string; bodyText: string }
    expect(savedPayload.bodyHtml).toContain('<p>Hi Taylor,</p><p>We are on track for Tuesday.</p>')
    expect((savedPayload.bodyHtml.match(/Alex Rivera/g) || []).length).toBe(1)
    expect((savedPayload.bodyHtml.match(/data-everybox-signature="true"/g) || []).length).toBe(1)
    expect((savedPayload.bodyHtml.match(/data-everybox-quote="true"/g) || []).length).toBe(1)

    // Reopen the saved draft as if opened from the Drafts folder
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'Re: Launch checklist',
        body: savedPayload.bodyText,
        bodyHtml: savedPayload.bodyHtml,
        draftThreadId: 'draft-launch-1'
      })
    })

    const reopenedEditor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    // Editable body contains ONLY the prose — not the signature or the quoted reply
    expect(reopenedEditor.innerHTML).toContain('We are on track for Tuesday.')
    expect(reopenedEditor.innerHTML).not.toContain('Alex Rivera')
    expect(reopenedEditor.innerHTML).not.toContain('Can you confirm the release date?')

    // Signature preview and collapsible quoted reply section are shown cleanly outside the editor
    expect(container.querySelector('[data-testid="composer-signature-preview"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="composer-quoted-section"]')).not.toBeNull()

    // Click Send on the reopened draft
    const sendBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send'
    ) as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })

    expect(queueSendSpy).toHaveBeenCalledTimes(1)
    const sentPayload = queueSendSpy.mock.calls[0][0] as { bodyHtml: string; bodyText: string }
    expect((sentPayload.bodyHtml.match(/Alex Rivera/g) || []).length).toBe(1)
    expect((sentPayload.bodyHtml.match(/data-everybox-signature="true"/g) || []).length).toBe(1)
    expect((sentPayload.bodyHtml.match(/Can you confirm the release date\?/g) || []).length).toBe(1)
  })

  it('respects per-account signatureEnabledByAccount toggle in Composer', async () => {
    useAppStore.setState({
      settings: makeSettings({ signatureEnabledByAccount: { 'acc-1': false } })
    })

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'taylor@example.com',
        subject: 'No signature test',
        body: 'Quick note'
      })
    })

    expect(container.querySelector('[data-testid="composer-signature-preview"]')).toBeNull()
    const sendBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send'
    ) as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })

    expect(queueSendSpy).toHaveBeenCalledTimes(1)
    const sentPayload = queueSendSpy.mock.calls[0][0] as { bodyHtml: string }
    expect(sentPayload.bodyHtml).not.toContain('Alex Rivera')
    expect(sentPayload.bodyHtml).not.toContain('data-everybox-signature')
  })
})

describe('AIDraftCard unified send formatting', () => {
  const sampleMsg: Message = {
    id: 'msg-1',
    threadId: 'thread-1',
    accountId: 'acc-1',
    remoteId: 'rem-1',
    messageIdHeader: '<orig-1@example.com>',
    from: { name: 'Jordan Lee', email: 'jordan@example.com' },
    to: [{ name: 'Alex Rivera', email: 'alex@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Project timeline',
    snippet: 'Can you share the updated milestones?',
    bodyText: 'Can you share the updated milestones?',
    bodyHtml: '<p>Can you share the updated milestones?</p>',
    date: Date.UTC(2026, 4, 2, 10, 0, 0),
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    attachments: []
  }

  const sampleThread: ThreadDetail = {
    id: 'thread-1',
    accountId: 'acc-1',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    remoteThreadId: 'rem-thread-1',
    subject: 'Project timeline',
    snippet: 'Can you share the updated milestones?',
    lastMessageAt: sampleMsg.date,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    participants: [sampleMsg.from, sampleMsg.to[0]],
    latestFrom: sampleMsg.from,
    messages: [sampleMsg]
  }

  it('formats markdown AI draft into semantic HTML, appends enabled signature, and includes quoted reply', () => {
    const account = makeAccount()
    const settings = makeSettings({ signatureEnabledByAccount: { 'acc-1': true } })

    const { payload } = buildAIDraftSendPayload({
      thread: sampleThread,
      latestMsg: sampleMsg,
      bodyText: 'Hi Jordan,\n\nHere are the **updated milestones**:\n\n- Design signoff\n- *Beta* launch\n\nSee https://example.com/roadmap for details.',
      fallbackSubject: 'Re: Project timeline',
      account,
      settings
    })

    expect(payload).not.toBeNull()
    expect(payload!.to).toEqual(['jordan@example.com'])
    expect(payload!.bodyHtml).toContain('<strong>updated milestones</strong>')
    expect(payload!.bodyHtml).toContain('<em>Beta</em>')
    expect(payload!.bodyHtml).toContain('<ul>')
    expect(payload!.bodyHtml).toContain('<li>Design signoff</li>')
    expect(payload!.bodyHtml).toContain('href="https://example.com/roadmap"')
    expect(payload!.bodyHtml).not.toContain('**updated milestones**')
    expect(payload!.bodyHtml).toContain('data-everybox-signature="true"')
    expect(payload!.bodyHtml).toContain('Alex Rivera')
    expect(payload!.bodyHtml).toContain('data-everybox-quote="true"')
    expect(payload!.bodyHtml).toContain('Can you share the updated milestones?')
  })

  it('omits signature when disabled for the account', () => {
    const account = makeAccount()
    const settings = makeSettings({ signatureEnabledByAccount: { 'acc-1': false } })
    expect(isAccountSignatureEnabled(account, settings)).toBe(false)

    const { payload } = buildAIDraftSendPayload({
      thread: sampleThread,
      latestMsg: sampleMsg,
      bodyText: 'Sounds good, thanks!',
      account,
      settings
    })

    expect(payload).not.toBeNull()
    expect(payload!.bodyHtml).not.toContain('Alex Rivera')
    expect(payload!.bodyHtml).not.toContain('data-everybox-signature')
    expect(payload!.bodyHtml).toContain('data-everybox-quote="true"')
  })
})
