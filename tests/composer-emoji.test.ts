// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../src/renderer/src/components/Composer'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  composeOutgoingEmail,
  extractPlainTextFromHtml,
  sanitizeRichHtml
} from '../src/renderer/src/utils/composerHtml'
import {
  EMOJI_CATALOG,
  EMOJI_CATEGORIES,
  findEmoticonMatchAtRange,
  loadRecentEmojis,
  matchEmoticonBeforeCaret,
  MAX_RECENT_EMOJIS,
  RECENT_EMOJIS_STORAGE_KEY,
  recordRecentEmoji,
  replaceRangeWithText,
  searchEmojis
} from '../src/renderer/src/utils/emoji'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAccount(): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3b82f6',
    icon: 'mail',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
}

function makeSettings(): AppSettings {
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
    }
  }
}

function setCollapsedCaret(node: Node, offset: number): void {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('emoji utility — emoticon matching & boundaries', () => {
  it.each([
    [':)', '🙂'],
    [':-)', '🙂'],
    ['=)', '🙂'],
    [':D', '😄'],
    [':-D', '😄'],
    ['=D', '😄'],
    [';)', '😉'],
    [';-)', '😉'],
    [':(', '🙁'],
    [':-(', '🙁'],
    ['=(', '🙁'],
    [":'(", '😢'],
    [":'-(", '😢'],
    [':P', '😛'],
    [':-P', '😛'],
    [':p', '😛'],
    [':-p', '😛'],
    [';P', '😜'],
    [';-P', '😜'],
    [';p', '😜'],
    [';-p', '😜'],
    [':O', '😮'],
    [':-O', '😮'],
    [':o', '😮'],
    [':-o', '😮'],
    [':/', '😕'],
    [':-/', '😕'],
    [':\\', '😕'],
    [':-\\', '😕'],
    [':|', '😐'],
    [':-|', '😐'],
    [':*', '😘'],
    [':-*', '😘'],
    ['>:(', '😠'],
    ['>:-(', '😠'],
    ['O:)', '😇'],
    ['O:-)', '😇'],
    ['B-)', '😎'],
    ['<3', '❤️'],
    ['</3', '💔'],
    ['^_^', '😊']
  ])('matches %s -> %s at start of text and after whitespace', (token, expectedEmoji) => {
    const startMatch = matchEmoticonBeforeCaret(token)
    expect(startMatch).toEqual({
      token,
      emoji: expectedEmoji,
      startIndex: 0,
      endIndex: token.length
    })

    const spaced = `Hello ${token}`
    const spacedMatch = matchEmoticonBeforeCaret(spaced)
    expect(spacedMatch).toEqual({
      token,
      emoji: expectedEmoji,
      startIndex: 6,
      endIndex: spaced.length
    })
  })

  it('allows opening delimiters and whitespace variants before emoticons', () => {
    for (const prefix of [' ', '\u00a0', '\t', '\n', '(', '[', '{', '"', "'"]) {
      const m = matchEmoticonBeforeCaret(`prefix${prefix}:)`)
      expect(m?.emoji).toBe('🙂')
      expect(m?.token).toBe(':)')
    }
  })

  it('does not match URLs, times, paths, list markers, or mid-word emoticons', () => {
    const nonMatches = [
      'https://example.com',
      'https:/',
      'http:/',
      '10:30',
      '8) item',
      '8)',
      'B) option',
      'B)',
      '(y)',
      '(n)',
      'foo:)',
      'hello:-D',
      'C:\\path',
      'C:\\',
      'D:\\',
      'test:/',
      'score:3'
    ]
    for (const sample of nonMatches) {
      expect(matchEmoticonBeforeCaret(sample), `expected "${sample}" not to match`).toBeNull()
    }
  })

  it('skips conversion inside <code>, <pre>, and <a>, and respects inline sibling boundaries', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<p><code>:)</code></p><pre>:-D</pre><p><a href="https://example.com"><span>&lt;3</span></a></p><p><strong>foo</strong>:)</p><p><strong>foo </strong>:)</p>'
    document.body.appendChild(root)

    try {
      const codeText = root.querySelector('code')!.firstChild!
      const codeRange = document.createRange()
      codeRange.setStart(codeText, 2)
      codeRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, codeRange)).toBeNull()

      const preText = root.querySelector('pre')!.firstChild!
      const preRange = document.createRange()
      preRange.setStart(preText, 3)
      preRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, preRange)).toBeNull()

      const linkText = root.querySelector('a span')!.firstChild!
      const linkRange = document.createRange()
      linkRange.setStart(linkText, 2)
      linkRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, linkRange)).toBeNull()

      // Immediately after <strong>foo</strong> without space -> mid-word, skip
      const ps = root.querySelectorAll('p')
      const midWordText = ps[2].childNodes[1] as Text
      const midWordRange = document.createRange()
      midWordRange.setStart(midWordText, 2)
      midWordRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, midWordRange)).toBeNull()

      // After <strong>foo </strong> with trailing space -> valid boundary, match
      const afterSpaceText = ps[3].childNodes[1] as Text
      const afterSpaceRange = document.createRange()
      afterSpaceRange.setStart(afterSpaceText, 2)
      afterSpaceRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, afterSpaceRange)?.emoji).toBe('🙂')
    } finally {
      root.remove()
    }
  })

  it('treats inline elements ending in <br> as a line boundary while keeping mid-word text blocked', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<p><b>foo<br></b>:)</p><p><b>foo<br><span></span></b>:)</p><p><b>foo<br>bar</b>:)</p>'
    document.body.appendChild(root)

    try {
      const ps = root.querySelectorAll('p')

      // <b>foo<br></b>:) -> starts a new line after <br>, should convert
      const afterBrText = ps[0].childNodes[1] as Text
      const afterBrRange = document.createRange()
      afterBrRange.setStart(afterBrText, 2)
      afterBrRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, afterBrRange)?.emoji).toBe('🙂')

      // <b>foo<br><span></span></b>:) -> empty trailing inline after <br>, should convert
      const afterBrEmptyText = ps[1].childNodes[1] as Text
      const afterBrEmptyRange = document.createRange()
      afterBrEmptyRange.setStart(afterBrEmptyText, 2)
      afterBrEmptyRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, afterBrEmptyRange)?.emoji).toBe('🙂')

      // <b>foo<br>bar</b>:) -> trailing word after <br>, mid-word, must not convert
      const afterBrWordText = ps[2].childNodes[1] as Text
      const afterBrWordRange = document.createRange()
      afterBrWordRange.setStart(afterBrWordText, 2)
      afterBrWordRange.collapse(true)
      expect(findEmoticonMatchAtRange(root, afterBrWordRange)).toBeNull()
    } finally {
      root.remove()
    }
  })

  it('uses document.execCommand("insertText") when available without also applying the DOM fallback', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello :)</p>'
    document.body.appendChild(root)

    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const execSpy = vi.fn((command: string, _showUi?: boolean, value?: string) => {
      if (command !== 'insertText' || typeof value !== 'string') return false
      const sel = window.getSelection()!
      expect(sel.rangeCount).toBe(1)
      const activeRange = sel.getRangeAt(0)
      expect(activeRange.toString()).toBe(':)')
      const node = activeRange.startContainer as Text
      const start = activeRange.startOffset
      node.replaceData(start, activeRange.endOffset - start, value)
      const next = document.createRange()
      next.setStart(node, start + value.length)
      next.collapse(true)
      sel.removeAllRanges()
      sel.addRange(next)
      return true
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execSpy
    })

    try {
      const textNode = root.querySelector('p')!.firstChild as Text
      const tokenRange = document.createRange()
      tokenRange.setStart(textNode, 6)
      tokenRange.setEnd(textNode, 8)

      const returnedRange = replaceRangeWithText(root, tokenRange, '🙂 ')

      expect(execSpy).toHaveBeenCalledTimes(1)
      expect(execSpy).toHaveBeenCalledWith('insertText', false, '🙂 ')
      // Exact single replacement confirms the DOM fallback did not also run
      expect(textNode.nodeValue).toBe('Hello 🙂 ')
      expect(returnedRange).not.toBeNull()
      expect(returnedRange!.collapsed).toBe(true)
      expect(returnedRange!.startContainer).toBe(textNode)
      expect(returnedRange!.startOffset).toBe('Hello 🙂 '.length)
    } finally {
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand)
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand
      }
      root.remove()
    }
  })
})

describe('emoji utility — catalog, search & recently used', () => {
  it('ships a curated offline catalog of 250-350 unique emojis across all categories', () => {
    expect(EMOJI_CATALOG.length).toBeGreaterThanOrEqual(250)
    expect(EMOJI_CATALOG.length).toBeLessThanOrEqual(350)
    const unique = new Set(EMOJI_CATALOG.map((e) => e.emoji))
    expect(unique.size).toBe(EMOJI_CATALOG.length)
    for (const cat of EMOJI_CATEGORIES) {
      expect(EMOJI_CATALOG.filter((e) => e.category === cat.id).length).toBeGreaterThan(10)
    }
  })

  it('finds expected emojis by everyday keywords', () => {
    expect(searchEmojis('thumbs').map((e) => e.emoji)).toContain('👍')
    expect(searchEmojis('party').map((e) => e.emoji)).toContain('🎉')
    expect(searchEmojis('fire')[0].emoji).toBe('🔥')
    expect(searchEmojis('laugh').map((e) => e.emoji)).toContain('😂')
    expect(searchEmojis('heart')[0].emoji).toBe('❤️')
    expect(searchEmojis('check')[0].emoji).toBe('✅')
    expect(searchEmojis('shrug')[0].emoji).toBe('🤷')
    expect(searchEmojis('coffee')[0].emoji).toBe('☕')
    expect(searchEmojis('rocket')[0].emoji).toBe('🚀')
    expect(searchEmojis('zzznomatch')).toEqual([])
  })

  it('persists, deduplicates, caps recently used emojis, and tolerates storage errors', () => {
    localStorage.clear()
    recordRecentEmoji('🚀')
    recordRecentEmoji('🔥')
    recordRecentEmoji('🚀')
    expect(loadRecentEmojis()).toEqual(['🚀', '🔥'])

    for (let i = 0; i < 20; i++) {
      recordRecentEmoji(EMOJI_CATALOG[i].emoji)
    }
    const capped = loadRecentEmojis()
    expect(capped.length).toBe(MAX_RECENT_EMOJIS)

    // Corrupted JSON
    localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, '{not-json')
    expect(loadRecentEmojis()).toEqual([])

    // Throwing storage
    const brokenStorage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      }
    }
    expect(loadRecentEmojis(brokenStorage)).toEqual([])
    expect(recordRecentEmoji('🎉', brokenStorage)).toEqual(['🎉'])
  })
})

describe('Composer emoji auto-conversion and EmojiPicker UI', () => {
  let container: HTMLDivElement
  let root: Root
  let queueSendSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    localStorage.clear()
    queueSendSpy = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      saveDraft: vi.fn().mockResolvedValue({ ok: true }),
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
      loadThreadAiMetaBatch: vi.fn().mockResolvedValue({}),
      getComposerAutosave: vi.fn().mockResolvedValue(null),
      saveComposerAutosave: vi.fn().mockResolvedValue({ ok: true }),
      deleteComposerAutosave: vi.fn().mockResolvedValue({ ok: true })
    }

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    useAppStore.setState({
      accounts: [makeAccount()],
      settings: makeSettings(),
      snippets: [{ id: 'snip-1', title: 'Thanks', body: 'Thanks so much!' }],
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

  async function openNewComposer(overrides: Partial<{ to: string; subject: string; body: string }> = {}) {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: overrides.to ?? 'taylor@example.com',
        subject: overrides.subject ?? 'Hello',
        body: overrides.body ?? ''
      })
    })
    return container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
  }

  it('auto-converts typed emoticons on Space and Enter while leaving pasted and hydrated text untouched', async () => {
    const editor = await openNewComposer({ body: 'Hydrated :) stays literal' })
    expect(editor.textContent).toBe('Hydrated :) stays literal')

    // Simulate live typing ":)" followed by Space
    await act(async () => {
      editor.innerHTML = '<p>Sounds good :)</p>'
      const textNode = editor.querySelector('p')!.firstChild as Text
      setCollapsedCaret(textNode, textNode.length)
      const spaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      editor.dispatchEvent(spaceEvent)
      expect(spaceEvent.defaultPrevented).toBe(true)
    })
    expect(editor.textContent).toBe('Sounds good 🙂 ')

    // Simulate live typing "<3" followed by Enter (Enter is not prevented so native newline proceeds)
    await act(async () => {
      editor.innerHTML = '<p>Love it &lt;3</p>'
      const textNode = editor.querySelector('p')!.firstChild as Text
      setCollapsedCaret(textNode, textNode.length)
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      editor.dispatchEvent(enterEvent)
      expect(enterEvent.defaultPrevented).toBe(false)
    })
    expect(editor.textContent).toBe('Love it ❤️')

    // Send and confirm bodyHtml/bodyText state synced immediately from conversion
    const sendBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send'
    ) as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })
    expect(queueSendSpy).toHaveBeenCalledTimes(1)
    const sent = queueSendSpy.mock.calls[0][0] as { bodyHtml: string; bodyText: string }
    expect(sent.bodyHtml).toContain('Love it ❤️')
    expect(sent.bodyText).toContain('Love it ❤️')
  })

  it('does not convert emoticons on paste, during IME composition, or inside <code>/<a>', async () => {
    const editor = await openNewComposer()

    // Pasted text containing emoticons must stay untouched
    await act(async () => {
      editor.innerHTML = '<p>Pasted :) text</p>'
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: { getData: (t: string) => string }
      }
      pasteEvent.clipboardData = {
        getData: (t: string) => (t === 'text/plain' ? 'Pasted :) text' : '')
      }
      editor.dispatchEvent(pasteEvent)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(editor.textContent).toBe('Pasted :) text')

    // IME composition must skip conversion
    await act(async () => {
      editor.innerHTML = '<p>Hi :)</p>'
      const textNode = editor.querySelector('p')!.firstChild as Text
      setCollapsedCaret(textNode, textNode.length)
      editor.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
      editor.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    expect(editor.textContent).toBe('Hi :)')

    // Inside <code> must skip conversion
    await act(async () => {
      editor.innerHTML = '<p><code>:)</code></p>'
      const codeText = editor.querySelector('code')!.firstChild as Text
      setCollapsedCaret(codeText, codeText.length)
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(editor.querySelector('code')!.textContent).toBe(':)')
  })

  it('opens EmojiPicker, searches by keyword, inserts at caret, persists recents, and closes on Escape', async () => {
    const editor = await openNewComposer()

    // Place caret in the middle of existing text
    await act(async () => {
      editor.innerHTML = '<p>Launch day!</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      const textNode = editor.querySelector('p')!.firstChild as Text
      setCollapsedCaret(textNode, 7) // right after "Launch "
    })

    // Open EmojiPicker via toolbar button
    const emojiBtn = container.querySelector('button[aria-label="Insert emoji"]') as HTMLButtonElement
    expect(emojiBtn).not.toBeNull()
    await act(async () => {
      emojiBtn.click()
    })

    const picker = container.querySelector('[data-testid="emoji-picker"]') as HTMLDivElement
    expect(picker).not.toBeNull()

    // Search for "rocket" and press Enter to insert first match
    const searchInput = picker.querySelector('input[aria-label="Search emojis"]') as HTMLInputElement
    expect(searchInput).not.toBeNull()
    await act(async () => {
      setInputValue(searchInput, 'rocket')
    })
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    // Picker closes and rocket emoji was inserted at the exact saved caret offset
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull()
    expect(editor.textContent).toBe('Launch 🚀day!')
    expect(loadRecentEmojis()).toEqual(['🚀'])

    // Reopen picker and confirm Recently used section is populated
    await act(async () => {
      emojiBtn.click()
    })
    const recentSection = container.querySelector('[data-testid="emoji-recent-section"]')
    expect(recentSection).not.toBeNull()
    expect(recentSection!.textContent).toContain('🚀')

    // Shift+Click keeps picker open for inserting multiple emojis
    const fireBtn = container.querySelector('[data-testid="emoji-picker"] button[aria-label="Fire"]') as HTMLButtonElement
    expect(fireBtn).not.toBeNull()
    await act(async () => {
      fireBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull()
    expect(editor.textContent).toBe('Launch 🚀🔥day!')
    expect(loadRecentEmojis()).toEqual(['🔥', '🚀'])

    // Pressing Escape closes only the EmojiPicker (not the Composer) and focuses the editor
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull()
    expect(useAppStore.getState().composer.open).toBe(true)
    expect(document.activeElement).toBe(editor)

    // Send and confirm inserted emojis are carried into outgoing bodyHtml & bodyText
    const sendBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send'
    ) as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })
    expect(queueSendSpy).toHaveBeenCalledTimes(1)
    const sent = queueSendSpy.mock.calls[0][0] as { bodyHtml: string; bodyText: string }
    expect(sent.bodyHtml).toContain('Launch 🚀🔥day!')
    expect(sent.bodyText).toContain('Launch 🚀🔥day!')
  })

  it('exercises the execCommand("insertText") branch for Space, Enter, and EmojiPicker inside Composer', async () => {
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const execSpy = vi.fn((command: string, _showUi?: boolean, value?: string) => {
      if (command !== 'insertText' || typeof value !== 'string') return false
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0) return false
      const r = sel.getRangeAt(0)
      if (r.startContainer === r.endContainer && r.startContainer.nodeType === Node.TEXT_NODE) {
        const tn = r.startContainer as Text
        const start = r.startOffset
        tn.replaceData(start, r.endOffset - start, value)
        const next = document.createRange()
        next.setStart(tn, start + value.length)
        next.collapse(true)
        sel.removeAllRanges()
        sel.addRange(next)
        return true
      }
      r.deleteContents()
      const tn = document.createTextNode(value)
      r.insertNode(tn)
      const next = document.createRange()
      next.setStart(tn, value.length)
      next.collapse(true)
      sel.removeAllRanges()
      sel.addRange(next)
      return true
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execSpy
    })

    try {
      const editor = await openNewComposer()

      // Space conversion through execCommand
      await act(async () => {
        editor.innerHTML = '<ul><li>List item :)</li></ul>'
        const liText = editor.querySelector('li')!.firstChild as Text
        setCollapsedCaret(liText, liText.length)
        const spaceEv = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
        editor.dispatchEvent(spaceEv)
        expect(spaceEv.defaultPrevented).toBe(true)
      })
      expect(editor.querySelector('li')!.textContent).toBe('List item 🙂 ')
      expect(execSpy).toHaveBeenLastCalledWith('insertText', false, '🙂 ')

      // Enter conversion through execCommand (native Enter not prevented)
      await act(async () => {
        editor.innerHTML = '<ul><li>Done &lt;3</li></ul>'
        const liText = editor.querySelector('li')!.firstChild as Text
        setCollapsedCaret(liText, liText.length)
        const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        editor.dispatchEvent(enterEv)
        expect(enterEv.defaultPrevented).toBe(false)
      })
      expect(editor.querySelector('li')!.textContent).toBe('Done ❤️')
      expect(execSpy).toHaveBeenLastCalledWith('insertText', false, '❤️')

      // EmojiPicker insertion through execCommand without double-insert
      const emojiBtn = container.querySelector('button[aria-label="Insert emoji"]') as HTMLButtonElement
      await act(async () => {
        emojiBtn.click()
      })
      const searchInput = container.querySelector('input[aria-label="Search emojis"]') as HTMLInputElement
      await act(async () => {
        setInputValue(searchInput, 'rocket')
      })
      await act(async () => {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(editor.querySelector('li')!.textContent).toBe('Done ❤️🚀')
      expect(execSpy).toHaveBeenLastCalledWith('insertText', false, '🚀')
      expect(execSpy).toHaveBeenCalledTimes(3)
    } finally {
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand)
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand
      }
    }
  })

  it('enforces mutual exclusion with other popovers and closes on outside click and minimize', async () => {
    await openNewComposer()

    const emojiBtn = container.querySelector('button[aria-label="Insert emoji"]') as HTMLButtonElement
    const linkBtn = container.querySelector('button[aria-label="Insert link"]') as HTMLButtonElement
    const snippetsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Snippets')
    ) as HTMLButtonElement
    const minimizeBtn = container.querySelector('button[aria-label="Minimize composer"]') as HTMLButtonElement

    // Opening Link closes EmojiPicker
    await act(async () => {
      emojiBtn.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull()
    await act(async () => {
      linkBtn.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull()

    // Opening EmojiPicker closes Snippets
    await act(async () => {
      snippetsBtn.click()
    })
    expect(container.textContent).toContain('Thanks so much!')
    await act(async () => {
      emojiBtn.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Thanks so much!')

    // Clicking outside inside composer dialog closes EmojiPicker
    const subjectInput = container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    await act(async () => {
      subjectInput.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull()

    // Minimizing closes EmojiPicker
    await act(async () => {
      emojiBtn.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull()
    await act(async () => {
      minimizeBtn.click()
    })
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull()
  })
})

describe('outgoing email pipeline preserves Unicode emojis', () => {
  it('passes standard and multi-codepoint emojis intact through sanitizeRichHtml, extractPlainTextFromHtml, and composeOutgoingEmail', () => {
    const sample = 'Shipped it 🚀🥳🤯 Thanks team 🙏❤️🫶 — 🧑‍💻 ready ✅'
    const rawHtml = `<p>${sample}</p>`

    const sanitized = sanitizeRichHtml(rawHtml)
    expect(sanitized).toBe(`<p>${sample}</p>`)

    const plain = extractPlainTextFromHtml(sanitized)
    expect(plain).toBe(sample)

    const composed = composeOutgoingEmail({
      bodyHtml: sanitized,
      bodyText: plain,
      signatureHtml: '<p>Best 👋</p>',
      signatureEnabled: true
    })
    expect(composed.bodyHtml).toContain(sample)
    expect(composed.bodyHtml).toContain('Best 👋')
    expect(composed.bodyText).toContain(sample)
    expect(composed.bodyText).toContain('Best 👋')
  })
})
