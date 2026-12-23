// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../src/renderer/src/components/Composer'
import { buildAIDraftSendPayload } from '../src/renderer/src/components/AIDraftCard'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadDetail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const account = { id: 'acc-1', provider: 'gmail', name: 'Work', email: 'alex@example.com', color: '#3b82f6', isEnabled: true } as Account
const settings = (blockRemoteImages: boolean): AppSettings =>
  ({
    theme: 'dark',
    uiTheme: 'everybox',
    undoSendSeconds: 5,
    ai: { provider: 'ollama' },
    privacy: { blockRemoteImages, stripTrackingPixels: true, trustedImageSenders: [] }
  }) as unknown as AppSettings

let container: HTMLDivElement
let root: Root
const saveDraft = vi.fn().mockResolvedValue({ ok: true })
const draftReply = vi.fn()

beforeEach(async () => {
  saveDraft.mockClear()
  ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(
    { saveDraft, draftReply },
    { get: (own: Record<string, unknown>, name: string) => own[name] ?? (() => Promise.resolve(undefined)) }
  )
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (cb(0), 1))
  document.execCommand = vi.fn((_command: string, _ui?: boolean, html?: string) => {
    editor().innerHTML += html ?? ''
    return true
  }) as never
  useAppStore.setState({ accounts: [account], settings: settings(true), snippets: [], refreshAll: async () => {} })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(React.createElement(Composer)))
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const editor = (): HTMLDivElement => container.querySelector<HTMLDivElement>('[aria-label="Message body"]')!
const loadedImages = (): string[] => Array.from(editor().querySelectorAll('img'), (img) => img.getAttribute('src') || '').filter(Boolean)
const button = (label: string): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
async function click(label: string): Promise<void> {
  await act(async () => button(label)!.click())
}
let opened = 0
async function openDraft(bodyHtml: string, more: object = {}): Promise<void> {
  opened += 1
  await act(async () =>
    useAppStore.getState().openComposer({ mode: 'reply', accountId: 'acc-1', to: 'pat@example.com', subject: `Hi ${opened}`, body: '', bodyHtml, draftThreadId: `draft-${opened}`, ...more })
  )
}
async function type(text: string): Promise<void> {
  await act(async () => {
    editor().prepend(text)
    editor().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function paste(html: string): Promise<void> {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.assign(event, { clipboardData: { getData: (kind: string) => (kind === 'text/html' ? html : '') } })
  await act(async () => editor().dispatchEvent(event))
}
async function savedHtml(): Promise<string> {
  await click('Save draft')
  return saveDraft.mock.lastCall![0].bodyHtml
}

describe('images in a reopened draft while remote images are blocked', () => {
  const foreign = (n: number): string => `<p>Hello</p><blockquote type="cite">Quoted <img alt="logo" src="https://a.example/${n}.png"><img src="cid:inline-1"></blockquote>`

  it('shows only attached images, keeps the others in the draft and loads them on request', async () => {
    await openDraft(foreign(1))
    expect(loadedImages()).toEqual(['cid:inline-1'])
    await type('More. ')
    expect(loadedImages()).toEqual(['cid:inline-1'])
    expect(await savedHtml()).toContain('<img src="https://a.example/1.png" alt="logo">')

    await openDraft(foreign(2))
    await click('Load images')
    expect(loadedImages()).toEqual(['https://a.example/2.png', 'cid:inline-1'])
    expect(button('Load images')).toBeUndefined()
    expect(await savedHtml()).toContain('<img src="https://a.example/2.png" alt="logo">')
  })

  it('keeps showing an image the person pasted', async () => {
    await openDraft('<p>Hello</p>')
    await paste('<p>Look <img src="https://b.example/mine.png"></p>')
    expect(loadedImages()).toEqual(['https://b.example/mine.png'])
    const saved = await savedHtml()
    expect(saved).toContain('https://b.example/mine.png')
    await openDraft(saved)
    expect(loadedImages()).toEqual(['https://b.example/mine.png'])
  })

  it('leaves a hidden image hidden when it is cut and pasted, without losing it', async () => {
    await openDraft(foreign(3))
    const cut = editor().querySelector('blockquote')!.outerHTML
    await openDraft('<p>Hello</p>')
    await paste(cut)
    expect(loadedImages()).toEqual(['cid:inline-1'])
    expect(await savedHtml()).toContain('https://a.example/3.png')
  })

  it('shows everything when images are not blocked', async () => {
    useAppStore.setState({ settings: settings(false) })
    await openDraft(foreign(4))
    expect(loadedImages()).toEqual(['https://a.example/4.png', 'cid:inline-1'])
    expect(button('Load images')).toBeUndefined()
  })
})

describe('images in text written by an assistant', () => {
  const draft = 'Hi **Pat**\n\n![x](https://a.example/p?d=secret) <img src="https://a.example/q?d=secret"> ![chart](cid:chart-1)'

  it.each([true, false])('never come from the web, blocked images or not (%s)', async (block) => {
    useAppStore.setState({ settings: settings(block) })
    await openDraft('', { bodyHtml: undefined, body: draft, draftThreadId: undefined })
    expect(editor().innerHTML).toContain('<strong>Pat</strong>')
    expect(loadedImages()).toEqual(['cid:chart-1'])
    expect(editor().innerHTML).not.toContain('a.example')

    draftReply.mockResolvedValue({ draft: `Again ${draft}`, providerLabel: 'Local' })
    await openDraft('', { bodyHtml: undefined, body: '', draftThreadId: undefined, replyToThreadId: 'thread-1' })
    await click('Draft reply')
    expect(editor().innerHTML).toContain('Again')
    expect(loadedImages()).toEqual(['cid:chart-1'])
    expect(editor().innerHTML).not.toContain('a.example')
  })

  it('are not sent from the draft card either', () => {
    const latestMsg = { id: 'm', from: { email: 'pat@example.com' }, to: [], cc: [], date: 0, subject: 'Hi', bodyHtml: '', bodyText: 'Hi' }
    const thread = { id: 't', accountId: 'acc-1', accountEmail: 'alex@example.com', subject: 'Hi', messages: [latestMsg] } as unknown as ThreadDetail
    const { payload } = buildAIDraftSendPayload({ thread, latestMsg: thread.messages[0], bodyText: draft, settings: settings(true) })
    expect(payload!.bodyHtml).not.toContain('<img src="http')
    expect(payload!.bodyHtml).toContain('cid:chart-1')
  })
})
