// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { simpleParser } from 'mailparser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildGmailRawMime } from '../src/main/mail/gmail-sync'
import { isSafeInlineImageMime } from '../src/main/mail/inline-cid'
import { OUTGOING_HTML_ROOT_STYLE } from '../src/main/mail/rfc822-builder'
import { buildAIDraftSendPayload } from '../src/renderer/src/components/AIDraftCard'
import { Composer } from '../src/renderer/src/components/Composer'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { composeOutgoingEmail } from '../src/renderer/src/utils/composerHtml'
import { collapseQuotedReplies } from '../src/renderer/src/utils/quoteCollapse'
import { sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'
import type { Account, AppSettings, Message, SendEmailPayload, ThreadDetail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('end-to-end email formatting integration', () => {
  it('round-trips Composer HTML+text through multipart/alternative MIME and incoming reader quote collapse', async () => {
    const composed = composeOutgoingEmail({
      bodyHtml:
        '<p>Hi team,</p><p>Here are the release notes:</p><ul><li>Faster search</li><li>Cleaner formatting</li></ul>',
      signatureHtml: '<p>Best,<br>Alex Rivera</p>',
      signatureEnabled: true,
      quotedHtml:
        '<div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 12, 2026 at 10:00 AM Sam wrote:</div><blockquote>Can you share the notes?</blockquote></div>',
      quotedText: '\n\nOn Mon, Oct 12, 2026 at 10:00 AM Sam wrote:\n> Can you share the notes?',
      includeQuoted: true
    })

    const payload: SendEmailPayload = {
      accountId: 'acc-1',
      to: ['sam@example.com'],
      subject: 'Re: Release notes',
      bodyHtml: composed.bodyHtml,
      bodyText: composed.bodyText
    }

    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload)
    expect(rawMime).toContain('Content-Type: multipart/alternative;')

    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.text).toContain('Hi team,\n\nHere are the release notes:')
    expect(parsed.text).toContain('- Faster search')
    expect(parsed.text).toContain('- Cleaner formatting')
    expect(parsed.text).toContain('Best,\nAlex Rivera')
    expect(parsed.text).toContain('> Can you share the notes?')

    const parsedHtml = typeof parsed.html === 'string' ? parsed.html : ''
    expect(parsedHtml).toContain(OUTGOING_HTML_ROOT_STYLE)

    const sanitized = sanitizeEmailHtml(parsedHtml)
    const root = document.createElement('div')
    root.innerHTML = sanitized.html
    const collapsed = collapseQuotedReplies(root)
    expect(collapsed).toBe(1)
    const toggle = root.querySelector('.eb-quote-toggle')
    const hiddenContent = root.querySelector('.eb-quote-content')
    expect(toggle).not.toBeNull()
    expect(hiddenContent?.hasAttribute('hidden')).toBe(true)
    expect(root.textContent).toContain('Faster search')
    expect(root.textContent).toContain('Alex Rivera')
  })

  it('sends AIDraftCard replies through the unified composer pipeline into multipart/alternative MIME', async () => {
    const latestMsg: Message = {
      id: 'acc-1|msg-1',
      accountId: 'acc-1',
      threadId: 'acc-1|t-1',
      remoteId: 'msg-1',
      messageIdHeader: '<orig-1@example.com>',
      from: { name: 'Sam Taylor', email: 'sam@example.com' },
      to: [{ name: 'Alex Rivera', email: 'alex@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Budget review',
      snippet: 'Can we meet Thursday?',
      bodyText: 'Can we meet Thursday?',
      bodyHtml: '<p>Can we meet Thursday?</p>',
      date: Date.parse('2026-10-14T15:00:00Z'),
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['Inbox'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0
    }
    const thread: ThreadDetail = {
      id: 'acc-1|t-1',
      accountId: 'acc-1',
      accountColor: '#2563eb',
      accountEmail: 'alex@example.com',
      subject: 'Budget review',
      snippet: 'Can we meet Thursday?',
      participants: [latestMsg.from, latestMsg.to[0]],
      lastMessageAt: latestMsg.date,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['Inbox'],
      messages: [latestMsg]
    }

    const { payload } = buildAIDraftSendPayload({
      thread,
      latestMsg,
      bodyText: 'Hi Sam,\n\nThursday at 2pm works great.\n\nThanks,\nAlex',
      account: { id: 'acc-1', signatureHtml: '<p>Alex Rivera<br>Product Team</p>' },
      settings: null
    })

    expect(payload).not.toBeNull()
    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload!)
    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.text).toContain('Hi Sam,\n\nThursday at 2pm works great.')
    expect(parsed.text).toContain('Alex Rivera\nProduct Team')
    expect(parsed.html).toContain(OUTGOING_HTML_ROOT_STYLE)
    expect(parsed.html).toContain('data-everybox-signature')
    expect(parsed.html).toContain('data-everybox-quote')
  })

  it('keeps sanitizeEmailHtml and inline-cid safe image MIME allowlists aligned', () => {
    const allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']
    for (const mime of allowed) {
      expect(isSafeInlineImageMime(mime)).toBe(true)
      const html = `<img src="data:${mime};base64,AAAA" alt="ok">`
      expect(sanitizeEmailHtml(html).html).toContain(`data:${mime};base64,AAAA`)
    }

    expect(isSafeInlineImageMime('image/svg+xml')).toBe(false)
    expect(sanitizeEmailHtml('<img src="data:image/svg+xml;base64,AAAA" alt="no">').html).not.toContain('data:image/svg+xml')
  })
})

describe('Composer draft quote undo and send shortcut signature regressions', () => {
  const TEST_ACCOUNT: Account = {
    id: 'acc-1',
    name: 'Work Mail',
    email: 'alex@example.com',
    provider: 'gmail',
    color: '#2563eb',
    signatureHtml: '<p>Best,<br>Alex Rivera</p>',
    isEnabled: true,
    syncStatus: 'idle'
  }

  const TEST_SETTINGS: AppSettings = {
    theme: 'dark',
    uiTheme: 'everybox',
    density: 'comfortable',
    undoSendSeconds: 5,
    privacy: {
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    ai: {
      provider: 'none'
    },
    autopilot: {
      autoPreDraftPeople: false,
      preDraftDisabledAccountIds: [],
      preDraftAlwaysSenders: [],
      preDraftExcludedSenders: [],
      waitingDismissedThreadIds: [],
      autoClean2FAHours: null
    }
  } as AppSettings

  let container: HTMLDivElement
  let root: Root
  let queuedPayloads: SendEmailPayload[]
  const originalQueueSendWithUndo = useAppStore.getState().queueSendWithUndo

  beforeEach(() => {
    localStorage.clear()
    queuedPayloads = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      saveDraft: vi.fn().mockResolvedValue({ ok: true }),
      sendEmail: vi.fn().mockResolvedValue({ ok: true }),
      searchContacts: vi.fn().mockResolvedValue([]),
      listAccounts: vi.fn().mockResolvedValue([TEST_ACCOUNT]),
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

    useAppStore.setState({
      accounts: [TEST_ACCOUNT],
      settings: TEST_SETTINGS,
      snippets: [],
      toast: null,
      queueSendWithUndo: (payload, draftRestore, seconds) => {
        queuedPayloads.push(payload)
        originalQueueSendWithUndo(payload, draftRestore, seconds)
      },
      composer: {
        open: false,
        minimized: false,
        sessionId: 0,
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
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
    useAppStore.setState({ queueSendWithUndo: originalQueueSendWithUndo })
    container.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('preserves a saved draft quote across Draft saved undo and Undo send', async () => {
    const savedDraftHtml =
      '<p>Following up on this.</p><div data-everybox-quote="true"><div class="gmail_quote"><div>On Mon, Oct 12, 2026 Sam wrote:</div><blockquote>Original question from Sam.</blockquote></div></div>'

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: TEST_ACCOUNT.id,
        to: 'sam@example.com',
        subject: 'Re: Follow-up',
        body: 'Following up on this.',
        bodyHtml: savedDraftHtml,
        draftThreadId: 'acc-1|draft-1',
        draftRemoteId: 'draft-1'
      })
    })

    // Edit the reopened draft so closing via Escape saves changes and shows "Draft saved"
    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor.innerHTML = '<p>Following up on this — updated.</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Close via Escape ("Draft saved" toast) and trigger Undo
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    const draftSavedToast = useAppStore.getState().toast
    expect(draftSavedToast?.message).toBe('Draft saved')
    expect(draftSavedToast?.undo).toBeTypeOf('function')

    await act(async () => {
      await draftSavedToast!.undo!()
    })

    // Send via Ctrl+Enter, then trigger Undo send
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    expect(queuedPayloads).toHaveLength(1)
    expect(queuedPayloads[0]?.bodyHtml).toContain('Original question from Sam.')
    expect(queuedPayloads[0]?.bodyText).toContain('Original question from Sam.')

    const sendToast = useAppStore.getState().toast
    expect(sendToast?.undo).toBeTypeOf('function')
    await act(async () => {
      await sendToast!.undo!()
    })

    // Send again from the restored composer — quoted conversation must STILL be included
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    expect(queuedPayloads).toHaveLength(2)
    expect(queuedPayloads[1]?.bodyHtml).toContain('Original question from Sam.')
    expect(queuedPayloads[1]?.bodyText).toContain('Original question from Sam.')
  })

  it('honors unchecking Include signature when sending via keyboard shortcut without typing again', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'sam@example.com',
        subject: 'Quick note',
        body: 'Just a quick note.'
      })
    })

    const sigCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement | null
    expect(sigCheckbox).not.toBeNull()
    expect(sigCheckbox!.checked).toBe(true)

    // Uncheck "Include signature" and immediately press Ctrl+Enter without editing body text
    await act(async () => {
      sigCheckbox!.click()
    })
    expect(sigCheckbox!.checked).toBe(false)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })

    expect(queuedPayloads).toHaveLength(1)
    expect(queuedPayloads[0]?.bodyHtml).not.toContain('Alex Rivera')
    expect(queuedPayloads[0]?.bodyHtml).not.toContain('data-everybox-signature')
    expect(queuedPayloads[0]?.bodyText).not.toContain('Alex Rivera')
  })
})
