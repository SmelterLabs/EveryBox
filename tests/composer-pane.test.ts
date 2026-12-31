// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, ThreadDetail } from '../src/shared/types'
import { Composer } from '../src/renderer/src/components/Composer'
import { ReadingPane } from '../src/renderer/src/components/ReadingPane'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { openThreadRow } from '../src/renderer/src/utils/savedDraft'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const draft = {
  id: 'm-1', threadId: 't-1', accountId: 'acc-1', remoteId: '41', from: { name: 'Alex', email: 'alex@example.com' },
  to: [{ name: 'Jordan', email: 'jordan@example.org' }], cc: [], bcc: [], subject: 'Trip plan', snippet: '',
  bodyText: 'Pack light.', bodyHtml: '<p>Pack light.</p>', date: 1, isRead: false, isStarred: false, isSent: false, isDraft: true,
  hasAttachments: false, attachments: [], folderRole: 'drafts', folderName: 'Drafts', category: 'people'
} as unknown as Message
const thread = {
  id: 't-1', accountId: 'acc-1', subject: 'Trip plan', messages: [draft], messageCount: 1, isRead: false, folderRole: 'drafts',
  participants: [], latestFrom: draft.from, category: 'people'
} as unknown as ThreadDetail

describe('writing in the reading pane', () => {
  const initial = useAppStore.getState()
  const store = () => useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let saveDraft: ReturnType<typeof vi.fn>
  let setRead: ReturnType<typeof vi.fn>
  let openThreadWindow: ReturnType<typeof vi.fn>

  const show = (withPane: boolean): Promise<void> =>
    act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          withPane ? React.createElement(ReadingPane, null, React.createElement('p', null, 'An open email')) : null,
          React.createElement(Composer)
        )
      )
    )
  const layout = () => container.querySelector<HTMLElement>('[data-composer-layout]')?.dataset.composerLayout
  const editor = () => container.querySelector<HTMLElement>('[aria-label="Message body"]')!
  const pane = () => container.querySelector('[data-testid="reading-pane"]')!
  const press = (label: string): Promise<void> =>
    act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
  const write = (html: string): Promise<void> =>
    act(async () => {
      editor().innerHTML = html
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

  beforeEach(async () => {
    saveDraft = vi.fn(async () => ({ ok: true }))
    setRead = vi.fn(async () => ({ ok: true }))
    openThreadWindow = vi.fn(async () => undefined)
    const known: Record<string, unknown> = {
      saveDraft, setRead, openThreadWindow, getThread: async () => thread, getComposerAutosave: async () => null,
      getMailboxCounts: async () => ({}), getThreadAiMeta: async () => null
    }
    ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(known, {
      get: (answers, name: string) => answers[name] ?? (async () => [])
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    useAppStore.setState(initial, true)
    useAppStore.setState({
      accounts: [{ id: 'acc-1', name: 'Work', email: 'alex@example.com', provider: 'imap', color: '#3b82f6', isEnabled: true }] as never
    })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await show(true)
    await act(async () => store().openComposer({ mode: 'new' }))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAppStore.setState(initial, true)
    vi.unstubAllGlobals()
  })

  it('opens over the open email, and moves to a window and back as the same text field', async () => {
    expect(layout()).toBe('pane')
    expect(pane().hasAttribute('inert')).toBe(true)
    await write('<p>Pack warm</p>')
    const field = editor()
    await act(async () =>
      container.querySelector('[data-testid="composer-header"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    )
    expect(layout()).toBe('window')
    expect(pane().hasAttribute('inert')).toBe(false)
    await press('Move to the reading pane')
    expect(layout()).toBe('pane')
    expect(editor()).toBe(field)
    expect(field.textContent).toBe('Pack warm')
    expect(saveDraft).not.toHaveBeenCalled()
  })

  it('goes to the bottom bar when another email is opened, and comes back with the text', async () => {
    await write('<p>Pack warm</p>')
    await act(async () => store().selectThread('t-1'))
    expect(store().composer).toMatchObject({ open: true, minimized: true })
    expect(setRead).toHaveBeenCalled()
    await press('Restore draft')
    expect(layout()).toBe('pane')
    expect(editor().textContent).toBe('Pack warm')
  })

  it('stays when the app itself picks the next email, which is then not marked as read', async () => {
    await act(async () => store().selectThread('t-1', { keepComposer: true }))
    await act(async () => store().selectThread('t-1', { autoDefault: true }))
    expect(store().selectedThreadId).toBe('t-1')
    expect(store().composer.minimized).toBe(false)
    expect(setRead).not.toHaveBeenCalled()
  })

  it('waits in the bar when the reading pane goes away, and opens in a window where there is none', async () => {
    await show(false)
    expect(store().composer).toMatchObject({ open: true, minimized: true })
    await press('Restore draft')
    expect(layout()).toBe('window')
    expect(container.querySelector('button[aria-label="Move to the reading pane"]')).toBeNull()
  })

  it('keeps what is being written in Drafts when another message is started', async () => {
    await write('<p>Pack warm</p>')
    await act(async () => store().openComposer({ mode: 'new' }))
    expect(saveDraft).toHaveBeenCalledTimes(1)
    expect(saveDraft.mock.calls[0][0].bodyText).toContain('Pack warm')
    expect(editor().textContent).toBe('')
  })

  it('leaves keys pressed outside the message alone', async () => {
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(store().composer.open).toBe(true)
    await act(async () => editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(store().composer.open).toBe(false)
  })

  it('double-clicking a draft opens it in a window, and in Sent the conversation as before', async () => {
    useAppStore.setState({ activeMailbox: 'drafts' })
    await act(async () => openThreadRow(thread))
    expect(layout()).toBe('window')
    expect(store().composer).toMatchObject({ draftRemoteId: '41', body: 'Pack light.' })
    expect(openThreadWindow).not.toHaveBeenCalled()
    useAppStore.setState({ activeMailbox: 'sent' })
    await act(async () => openThreadRow(thread))
    expect(openThreadWindow).toHaveBeenCalledWith('t-1')
  })
})
