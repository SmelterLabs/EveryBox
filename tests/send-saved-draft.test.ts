// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, SendEmailPayload, ThreadDetail } from '../src/shared/types'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({ EmailHtmlBody: () => null }))

import { ThreadList } from '../src/renderer/src/components/ThreadList'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { draftComposerState } from '../src/renderer/src/utils/savedDraft'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
HTMLElement.prototype.scrollIntoView = () => undefined

const message = (over: Partial<Message> = {}): Message =>
  ({
    id: 'm-draft', threadId: 't-1', accountId: 'acc-1', remoteId: '41',
    from: { name: 'Alex', email: 'alex@example.com' }, to: [{ name: 'Jordan', email: 'jordan@example.org' }], cc: [], bcc: [],
    subject: 'Trip plan', snippet: '', bodyText: 'Pack light.', bodyHtml: '<p>Pack light.</p>', date: 1_800_000_000_000,
    isRead: true, isStarred: false, isSent: false, isDraft: true, hasAttachments: false, attachments: [],
    folderRole: 'drafts', folderName: 'Drafts', labels: [], category: 'people', trackersBlocked: 0, ...over
  }) as Message

const thread = (messages: Message[]): ThreadDetail =>
  ({
    id: 't-1', accountId: 'acc-1', accountName: 'Work', accountEmail: 'alex@example.com', accountColor: '#3b82f6',
    subject: 'Trip plan', snippet: '', participants: [], latestFrom: messages[0].from, lastMessageAt: 1_800_000_000_000,
    messageCount: messages.length, isRead: true, isStarred: false, folderRole: 'drafts', folderName: 'Drafts',
    category: 'people', hasAttachments: false, trackersBlocked: 0, messages
  }) as unknown as ThreadDetail

describe('sending a saved draft as it is', () => {
  const initial = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let sendEmail: ReturnType<typeof vi.fn>
  let finishSend: (res: { ok: boolean; error?: string }) => void
  let stored: ThreadDetail | null

  const labels = (): string[] => Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim() || '')
  const click = async (label: string): Promise<void> => {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  const wait = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const open = async (detail: ThreadDetail, component: React.ReactElement = React.createElement(ThreadReader)): Promise<void> => {
    stored = detail
    await act(async () => {
      useAppStore.setState({ selectedThreadId: detail.id, selectedThread: detail, threads: [detail], activeMailbox: 'drafts' })
      root.render(component)
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    sendEmail = vi.fn(
      (_payload: SendEmailPayload) =>
        new Promise((resolve) => {
          finishSend = (res) => {
            if (res.ok) stored = null
            resolve(res)
          }
        })
    )
    const answers: Record<string, unknown> = {
      sendEmail,
      getThread: async () => stored,
      listThreads: async () => (stored ? [stored] : []),
      getMailboxCounts: async () => ({}),
      getThreadAiMetaBatch: async () => ({}),
      onAIStream: () => () => undefined
    }
    ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(answers, {
      get: (known, name: string) => known[name] ?? (async () => [])
    })
    useAppStore.setState(initial, true)
    useAppStore.setState({ activeView: 'mail' })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAppStore.setState(initial, true)
    vi.useRealTimers()
  })

  it('shows that it is sending until it is out, and offers no second way to send it meanwhile', async () => {
    await open(thread([message()]))
    await click('Send Draft')

    expect(container.textContent).toContain('Sending…')
    expect(labels()).not.toContain('Send Draft')
    expect(labels()).not.toContain('Edit & Send')
    expect(labels()).not.toContain('Edit Draft')
    expect(sendEmail).not.toHaveBeenCalled()

    // The undo time is over and the mail server is still busy
    await wait(8000)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Sending…')
    expect(labels()).not.toContain('Undo')
    expect(labels()).not.toContain('Send Draft')
    act(() => useAppStore.getState().openComposer(draftComposerState(stored!, message())))
    expect(useAppStore.getState().composer.open).toBe(false)

    await act(async () => finishSend({ ok: true }))
    expect(useAppStore.getState().toast?.message).toBe('Message sent')
    expect(useAppStore.getState().selectedThread).toBeNull()
    expect(useAppStore.getState().draftSends).toEqual({})
    expect(useAppStore.getState().composer.open).toBe(false)
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('Undo leaves the draft where it was, without opening the composer', async () => {
    await open(thread([message()]))
    await click('Send Draft')
    await click('Undo')
    await wait(10_000)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(useAppStore.getState().composer.open).toBe(false)
    expect(labels()).toContain('Send Draft')
    expect(await useAppStore.getState().performUndo()).toBe(false)
  })

  it('opening the draft to edit it during the undo time cancels the send', async () => {
    await open(thread([message()]))
    await click('Send Draft')
    act(() => useAppStore.getState().openComposer(draftComposerState(stored!, message())))
    await wait(10_000)
    expect(useAppStore.getState().composer).toMatchObject({ open: true, draftRemoteId: '41', body: 'Pack light.' })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('opening a draft that was just sent from the composer brings back the edited text', async () => {
    await open(thread([message()]))
    const edited = { ...draftComposerState(stored!, message()), body: 'Pack warm.' }
    const payload = {
      accountId: 'acc-1', to: ['jordan@example.org'], subject: 'Trip plan', bodyHtml: '', bodyText: 'Pack warm.', draftRemoteId: '41'
    }
    act(() => useAppStore.getState().queueSendWithUndo(payload, edited, 5))
    act(() => useAppStore.getState().openComposer(draftComposerState(stored!, message())))
    expect(useAppStore.getState().composer.body).toBe('Pack warm.')
    await wait(10_000)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('a draft open in a minimized composer is sent from there, not from the stored copy', async () => {
    await open(thread([message()]))
    act(() => {
      useAppStore.getState().openComposer(draftComposerState(stored!, message()))
      useAppStore.getState().minimizeComposer()
    })
    await click('Send Draft')
    await wait(10_000)
    expect(useAppStore.getState().composer).toMatchObject({ open: true, minimized: false })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('a failed send says why and keeps the draft ready to send', async () => {
    await open(thread([message()]))
    await click('Send Draft')
    await wait(5000)
    await act(async () => finishSend({ ok: false, error: 'The server did not answer.' }))
    expect(useAppStore.getState().toast?.message).toBe(
      'Your message was not sent and is still in Drafts. The server did not answer.'
    )
    expect(useAppStore.getState().composer.open).toBe(false)
    expect(labels()).toContain('Send Draft')
  })

  it('a reply draft goes out as an answer to the message it replies to', async () => {
    const received = message({ id: 'm-in', remoteId: '7', isDraft: false, folderRole: 'inbox', messageIdHeader: '<in@example.org>' })
    await open(thread([received, message()]))
    await click('Send Draft')
    await wait(5000)
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ threadId: 't-1', replyToMessageId: '<in@example.org>', draftRemoteId: '41' })
  })

  it('a click on a draft in the list selects and shows it, without opening the composer', async () => {
    await open(thread([message()]), React.createElement(ThreadList))
    act(() => useAppStore.setState({ selectedThreadId: null, selectedThread: null }))
    await act(async () => container.querySelector<HTMLElement>('[data-thread-id="t-1"]')!.click())
    expect(useAppStore.getState().selectedThreadId).toBe('t-1')
    expect(useAppStore.getState().selectedThread?.messages[0].remoteId).toBe('41')
    expect(useAppStore.getState().composer.open).toBe(false)
  })

  it.each([['Gmail', GmailShell], ['Outlook Classic', OutlookClassicShell]] as const)('works the same in the %s look', async (_name, Shell) => {
    localStorage.setItem('everybox:gmail:splitPane', '1')
    useAppStore.setState({ accounts: [{ id: 'acc-1', name: 'Work', email: 'alex@example.com', provider: 'imap', color: '#3b82f6', isEnabled: true }] as never })
    await open(thread([message()]), React.createElement(Shell, { searchInputRef: { current: null } }))
    await click('Send Draft')
    expect(container.textContent).toContain('Sending…')
    expect(labels()).not.toContain('Send Draft')
    expect(labels()).not.toContain('Edit & Send')
    await click('Undo')
    expect(labels()).toContain('Send Draft')
    expect(sendEmail).not.toHaveBeenCalled()
  })
})
