// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AI_STREAM_COALESCE_INTERVAL_MS,
  createAIStreamCoalescer
} from '../src/main/ai/stream-coalescer'
import { StreamingDraftBody } from '../src/renderer/src/components/AIDraftCard'
import { AssistantView, StreamingAssistantPreview } from '../src/renderer/src/components/AssistantView'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import * as paneZoomModule from '../src/renderer/src/hooks/usePaneZoom'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { AIStreamEvent, AppSettings, AssistantResponse, ThreadDetail } from '../src/shared/types'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSettings(): AppSettings {
  return {
    theme: 'dark',
    uiTheme: 'everybox',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 15,
    ai: {
      provider: 'ollama',
      localOpenAiUrl: '',
      localOpenAiModel: '',
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'llama3.2',
      lmStudioUrl: 'http://127.0.0.1:1234',
      lmStudioModel: '',
      anthropicModel: '',
      geminiModel: '',
      openaiModel: '',
      grokModel: '',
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
    }
  }
}

function makeThread(id = 'thread-1'): ThreadDetail {
  return {
    id,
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
    isRead: true,
    isStarred: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people',
    hasAttachments: false,
    messages: [
      {
        id: 'msg-1',
        threadId: id,
        accountId: 'acc-1',
        remoteId: 'rem-1',
        from: { name: 'Jordan Lee', email: 'jordan@example.com' },
        to: [{ name: 'Alex', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: 'Quarterly review',
        snippet: 'Can we meet Thursday?',
        bodyText: 'Can we meet Thursday at 2pm?',
        date: Date.now() - 60_000,
        isRead: true,
        isStarred: false,
        isSent: false,
        isDraft: false,
        hasAttachments: false,
        attachments: [],
        folderRole: 'inbox',
        folderName: 'Inbox',
        category: 'people',
        trackingBlockedCount: 0
      }
    ]
  }
}

describe('createAIStreamCoalescer (33ms delta-only IPC coalescer)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces rapid tokens into 33ms delta-only chunks, preserves order, and flushes pending deltas before done', () => {
    const emitted: AIStreamEvent[] = []
    const coalescer = createAIStreamCoalescer({
      requestId: 'req-1',
      kind: 'draft',
      emit: (ev) => emitted.push(ev)
    })

    // Push 20 tokens rapidly within the first 33ms window
    const tokens: string[] = []
    for (let i = 0; i < 20; i += 1) {
      const tok = `tok${i} `
      tokens.push(tok)
      coalescer.push(tok)
    }
    expect(emitted).toHaveLength(0)

    vi.advanceTimersByTime(AI_STREAM_COALESCE_INTERVAL_MS)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toEqual({
      requestId: 'req-1',
      kind: 'draft',
      delta: tokens.join('')
    })
    // Must never send O(N^2) accumulated payload
    expect('accumulated' in emitted[0]).toBe(false)

    // Push more tokens, then call done() before the 33ms window elapses
    coalescer.push('final ')
    coalescer.push('piece')
    coalescer.done()

    expect(emitted).toHaveLength(3)
    expect(emitted[1]).toEqual({ requestId: 'req-1', kind: 'draft', delta: 'final piece' })
    expect(emitted[2]).toEqual({ requestId: 'req-1', kind: 'draft', delta: '', done: true })

    // Reconstructed text is 100% identical to uncoalesced streaming
    const reconstructed = emitted.map((e) => e.delta).join('')
    expect(reconstructed).toBe(`${tokens.join('')}final piece`)

    // Late pushes/done after close are ignored
    coalescer.push('stale')
    coalescer.done()
    vi.advanceTimersByTime(100)
    expect(emitted).toHaveLength(3)
  })

  it('flushes pending deltas cleanly before error and ignores post-error events', () => {
    const emitted: AIStreamEvent[] = []
    const coalescer = createAIStreamCoalescer({
      requestId: 'req-err',
      kind: 'assistant',
      emit: (ev) => emitted.push(ev)
    })

    coalescer.push('partial ')
    coalescer.push('text')
    coalescer.error('Provider timed out')

    expect(emitted).toEqual([
      { requestId: 'req-err', kind: 'assistant', delta: 'partial text' },
      { requestId: 'req-err', kind: 'assistant', delta: '', error: 'Provider timed out', done: true }
    ])

    coalescer.push('after error')
    coalescer.done()
    vi.advanceTimersByTime(100)
    expect(emitted).toHaveLength(2)
  })

  it('flushes pending deltas on cancel and clears timer without emitting done', () => {
    const emitted: AIStreamEvent[] = []
    const coalescer = createAIStreamCoalescer({
      requestId: 'req-cancel',
      kind: 'draft',
      emit: (ev) => emitted.push(ev)
    })

    coalescer.push('before cancel')
    coalescer.cancel()

    expect(emitted).toEqual([{ requestId: 'req-cancel', kind: 'draft', delta: 'before cancel' }])

    coalescer.push('after cancel')
    coalescer.done()
    vi.advanceTimersByTime(100)
    expect(emitted).toHaveLength(1)
  })
})

describe('Leaf streaming components (rAF batching, requestId isolation, and zero parent re-renders)', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let listeners: Set<(ev: AIStreamEvent) => void>
  let rafQueue: Map<number, FrameRequestCallback>
  let nextRafId: number

  const flushRaf = async () => {
    const pending = Array.from(rafQueue.entries())
    rafQueue.clear()
    await act(async () => {
      for (const [, cb] of pending) cb(performance.now())
    })
  }

  beforeEach(() => {
    listeners = new Set()
    rafQueue = new Map()
    nextRafId = 1

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })
    HTMLElement.prototype.scrollIntoView = vi.fn()

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('StreamingDraftBody batches multiple deltas per animation frame, isolates requestId, and clears on error/requestId switch', async () => {
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      onAIStream: (cb: (ev: AIStreamEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      }
    }

    let leafRenders = 0
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'draft-leaf', onRender: () => { leafRenders += 1 } },
          React.createElement(StreamingDraftBody, { requestId: 'draft-A' })
        )
      )
    })

    // Wrong requestId and wrong kind are ignored
    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: 'draft-OTHER', kind: 'draft', delta: 'wrong thread' })
        cb({ requestId: 'draft-A', kind: 'assistant', delta: 'wrong kind' })
      }
    })
    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')).toBeNull()

    // First delta paints immediately; subsequent deltas within a frame coalesce into 1 rAF
    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: 'draft-A', kind: 'draft', delta: 'Hello ' })
        cb({ requestId: 'draft-A', kind: 'draft', delta: 'Jordan, ' })
        cb({ requestId: 'draft-A', kind: 'draft', delta: 'Thursday ' })
        cb({ requestId: 'draft-A', kind: 'draft', delta: 'works!' })
      }
    })
    const rendersBeforeRaf = leafRenders
    expect(rafQueue.size).toBe(1)

    await flushRaf()
    expect(leafRenders).toBe(rendersBeforeRaf + 1)
    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')?.textContent).toBe(
      'Hello Jordan, Thursday works!'
    )

    // Error event clears preview cleanly
    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: 'draft-A', kind: 'draft', delta: '', error: 'Failed', done: true })
      }
    })
    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')).toBeNull()

    // Switching requestId resets buffer and ignores stale draft-A chunks
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'draft-leaf', onRender: () => { leafRenders += 1 } },
          React.createElement(StreamingDraftBody, { requestId: 'draft-B' })
        )
      )
    })
    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: 'draft-A', kind: 'draft', delta: 'stale chunk' })
        cb({ requestId: 'draft-B', kind: 'draft', delta: 'Fresh reply' })
        cb({ requestId: 'draft-B', kind: 'draft', delta: '!', done: true })
      }
    })
    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')?.textContent).toBe('Fresh reply!')
  })

  it('StreamingAssistantPreview extracts JSON summary preview from delta-only chunks and ignores wrong requestIds', async () => {
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      onAIStream: (cb: (ev: AIStreamEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      }
    }

    await act(async () => {
      root.render(React.createElement(StreamingAssistantPreview, { requestId: 'ast-1' }))
    })

    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: 'ast-stale', kind: 'assistant', delta: '{"summary": "Wrong' })
        cb({ requestId: 'ast-1', kind: 'assistant', delta: '{"summary": "You have ' })
        cb({ requestId: 'ast-1', kind: 'assistant', delta: '2 urgent items"}' })
        cb({ requestId: 'ast-1', kind: 'assistant', delta: '', done: true })
      }
    })

    expect(container.querySelector('[data-testid="assistant-streaming-preview"]')?.textContent).toBe(
      'You have 2 urgent items'
    )
  })

  it('ThreadReader and AssistantView parent components do not re-render when streaming tokens arrive', async () => {
    let resolveDraft!: (v: unknown) => void
    let resolveAsk!: (v: AssistantResponse) => void
    const generatePreDraft = vi.fn(
      () => new Promise((resolve) => { resolveDraft = resolve })
    )
    const askAssistant = vi.fn(
      () => new Promise<AssistantResponse>((resolve) => { resolveAsk = resolve })
    )
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      generatePreDraft,
      askAssistant,
      onAIStream: (cb: (ev: AIStreamEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      }
    }

    const thread = makeThread()
    useAppStore.setState({
      settings: makeSettings(),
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
      selectedThread: thread,
      selectedThreadId: thread.id,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: [],
      refreshAll: vi.fn().mockResolvedValue(undefined)
    })

    // 1. ThreadReader does not re-render across 50 draft stream chunks
    const zoomSpy = vi.spyOn(paneZoomModule, 'usePaneZoom')
    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    const draftBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Draft Reply with AI')
    ) as HTMLButtonElement
    expect(draftBtn).toBeDefined()
    await act(async () => {
      draftBtn.click()
    })
    const draftReqId = (generatePreDraft.mock.calls[0][0] as { requestId: string }).requestId
    const readerRendersBeforeStream = zoomSpy.mock.calls.length

    await act(async () => {
      for (let i = 0; i < 50; i += 1) {
        for (const cb of listeners) {
          cb({ requestId: draftReqId, kind: 'draft', delta: `word${i} ` })
        }
      }
    })
    await flushRaf()

    expect(container.querySelector('[data-testid="ai-draft-streaming-preview"]')?.textContent).toContain('word49')
    // Parent ThreadReader did not re-render for any of the 50 stream chunks
    expect(zoomSpy.mock.calls.length).toBe(readerRendersBeforeStream)

    await act(async () => {
      resolveDraft({ ok: true, preDraft: { threadId: thread.id, accountId: 'acc-1', subject: 'Re: Quarterly review', body: 'Done', providerLabel: 'Ollama', createdAt: Date.now() } })
    })

    // 2. AssistantView does not re-render across 50 assistant stream chunks
    zoomSpy.mockClear()
    await act(async () => {
      root.render(React.createElement(AssistantView))
    })

    const starterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('What needs me today?')
    ) as HTMLButtonElement
    await act(async () => {
      starterBtn.click()
    })
    const askReqId = askAssistant.mock.calls[0][4] as string
    const assistantRendersBeforeStream = zoomSpy.mock.calls.length

    await act(async () => {
      for (const cb of listeners) {
        cb({ requestId: askReqId, kind: 'assistant', delta: '{"summary": "' })
      }
      for (let i = 0; i < 50; i += 1) {
        for (const cb of listeners) {
          cb({ requestId: askReqId, kind: 'assistant', delta: `item${i} ` })
        }
      }
    })
    await flushRaf()

    expect(container.querySelector('[data-testid="assistant-streaming-preview"]')?.textContent).toContain('item49')
    expect(zoomSpy.mock.calls.length).toBe(assistantRendersBeforeStream)

    await act(async () => {
      resolveAsk({
        ok: true,
        summary: 'All caught up',
        counts: { needsYou: 0, worthALook: 0, updates: 0 },
        dateRange: '',
        cards: [],
        followUps: [],
        providerLabel: 'Ollama'
      })
    })
  })
})
