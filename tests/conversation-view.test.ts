// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { arrangeConversation, latestMessageIndex } from '../packages/shared/src/message-folder'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { messageToAnswer } from '../src/renderer/src/utils/replyHelper'
import { findRepeatedSignature } from '../src/renderer/src/utils/repeatedSignature'
import type { Account, AppSettings, Message, ThreadDetail } from '../src/shared/types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const msg = (n: number, patch: Partial<Message> = {}): Message =>
  ({
    id: `m${n}`,
    accountId: 'a',
    threadId: 't',
    remoteId: `r${n}`,
    from: { name: `Person ${n}`, email: `p${n}@example.com` },
    to: [{ name: 'Me', email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Invoice',
    snippet: `snippet ${n}`,
    bodyText: `body ${n}`,
    bodyHtml: `<p>body ${n}</p>`,
    date: 1_700_000_000_000 + n * 60_000,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...patch
  }) as Message
const trash = { folderRole: 'trash', folderName: 'Trash' } as Partial<Message>
const ids = (list: Message[]): string[] => list.map((m) => m.id)

describe('the order of a conversation', () => {
  it('leads with the newest message that is not in Trash and sets trashed mail aside', () => {
    const messages = [msg(1), msg(2, trash), msg(3), msg(4, trash)]
    const layout = arrangeConversation(messages)
    expect(layout.lead?.id).toBe('m3')
    expect(ids(layout.earlier)).toEqual(['m1'])
    expect(ids(layout.trashed)).toEqual(['m4', 'm2'])
    expect(latestMessageIndex(messages)).toBe(2)
    expect(messageToAnswer(messages)?.id).toBe('m3')
  })

  it('leads with the newest message of all while Trash is viewed or when everything is in Trash', () => {
    const viewed = arrangeConversation([msg(1), msg(2, trash)], true)
    expect(viewed.lead?.id).toBe('m2')
    expect(ids(viewed.earlier)).toEqual(['m1'])
    expect(viewed.trashed).toEqual([])
    const allTrashed = arrangeConversation([msg(1, trash), msg(2, trash)])
    expect(allTrashed.lead?.id).toBe('m2')
    expect(ids(allTrashed.earlier)).toEqual(['m1'])
    expect(messageToAnswer([msg(1, trash), msg(2, trash)])?.id).toBe('m2')
  })

  it('keeps every message exactly once, open drafts first and discarded drafts with the trash', () => {
    const messages = [
      msg(1),
      msg(2, { isDraft: true, folderRole: 'drafts' }),
      msg(3, { ...trash, isDraft: true }),
      msg(4, { folderRole: 'archive' })
    ]
    const layout = arrangeConversation(messages)
    expect(ids(layout.drafts)).toEqual(['m2'])
    expect(layout.lead?.id).toBe('m4')
    expect(ids(layout.trashed)).toEqual(['m3'])
    expect([...layout.drafts, layout.lead!, ...layout.earlier, ...layout.trashed]).toHaveLength(4)
    expect(arrangeConversation([msg(1, { isDraft: true, folderRole: 'drafts' })]).lead).toBeUndefined()
  })
})

describe('a repeated signature', () => {
  const root = (html: string): HTMLElement => {
    const el = document.createElement('div')
    el.innerHTML = html
    return el
  }
  const hidden = (html: string, previous: string): string =>
    findRepeatedSignature(root(html), previous)
      .map((el) => el.textContent)
      .filter(Boolean)
      .join('|')

  it('is the ending shared with the previous email, whatever its markup', () => {
    const previous = '<div>Can we pay by card?</div><div><b>Dana Reed</b><br>Senior Manager</div>'
    expect(hidden('<p>Sounds good!</p><p>Dana Reed</p><p>Senior Manager</p>', previous)).toBe('Dana Reed|Senior Manager')
    expect(hidden('<p>Sounds good!<br>Dana Reed<br>Senior Manager</p>', previous)).toBe('Dana Reed|Senior Manager')
  })

  it('takes the blank lines above it, but not a picture', () => {
    const previous = '<p>Old</p><p>Dana Reed, Manager</p>'
    const el = root('<div>New</div><img><div><br></div><div>Dana Reed, Manager</div>')
    expect(findRepeatedSignature(el, previous).map((e) => e.outerHTML)).toEqual([
      '<div>Dana Reed, Manager</div>',
      '<div><br></div>'
    ])
  })

  it('never takes the first line, part of a line, or a short ending', () => {
    expect(hidden('<p>Same text as before</p>', '<p>Same text as before</p>')).toBe('')
    expect(hidden('<p>Hello</p><p>Please call <b>Dana Reed Senior</b></p>', '<p>Hi</p><p>Dana Reed Senior</p>')).toBe('')
    expect(hidden('<p>New dates attached</p><p>Thanks!</p>', '<p>One</p><p>Thanks!</p>')).toBe('')
  })

  it('reads only the end of an email built to be slow', () => {
    const deep = '<div>'.repeat(100) + '<i>x</i>'.repeat(20_000) + '</div>'.repeat(100)
    const started = performance.now()
    findRepeatedSignature(root(deep), `<p>${'x'.repeat(200_000)}</p>`)
    expect(performance.now() - started).toBeLessThan(3000)
  })

  it('leaves quoted mail in its place', () => {
    const quote = '<div class="eb-quote-collapse">earlier mail</div>'
    const el = root(`<div>New text</div><div><div>Dana Reed, Manager</div>${quote}</div>`)
    const found = findRepeatedSignature(el, '<p>Old</p><p>Dana Reed, Manager</p>')
    expect(found.map((e) => e.textContent)).toEqual(['Dana Reed, Manager'])
    expect(el.querySelector('.eb-quote-collapse')?.textContent).toBe('earlier mail')
  })
})

describe('the open conversation', () => {
  const initial = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  const account = (id: string): Account =>
    ({ id, provider: 'imap', name: id, email: `${id}@example.com`, color: '#f0824f', isEnabled: true }) as Account

  beforeEach(() => {
    ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(
      {},
      {
        get: (_t, prop: string) =>
          prop.startsWith('on') ? () => () => {} : () => Promise.resolve(prop === 'listCalendarEvents' ? [] : { ok: true })
      }
    )
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAppStore.setState(initial, true)
  })

  const open = async (messages: Message[], accounts = [account('a'), account('b')]): Promise<void> => {
    const thread = {
      ...msg(0),
      id: 't',
      accountEmail: 'me@example.com',
      accountColor: '#f0824f',
      participants: [],
      latestFrom: messages[0].from,
      messageCount: messages.length,
      messages
    } as unknown as ThreadDetail
    useAppStore.setState({
      accounts,
      activeMailbox: 'inbox',
      settings: { privacy: { trustedImageSenders: [] } } as unknown as AppSettings,
      selectedThreadId: 't',
      selectedThread: thread
    })
    await act(async () => root.render(React.createElement(ThreadReader)))
  }
  const cards = (): string[] =>
    Array.from(container.querySelectorAll('[data-message]')).map(
      (el) => `${el.getAttribute('data-message')} ${el.textContent!.match(/Person \d+/)?.[0]}`
    )
  const pile = (kind: string): HTMLButtonElement | null => container.querySelector(`[data-message-pile="${kind}"]`)

  it('shows the newest first, three before it, and piles for the rest', async () => {
    await open([msg(1), msg(2), msg(3), msg(4), msg(5), msg(6), msg(7, trash)])
    expect(cards()).toEqual(['latest Person 6', 'earlier Person 5', 'earlier Person 4', 'earlier Person 3'])
    expect(pile('older')?.textContent).toContain('Older2')
    expect(pile('trash')?.textContent).toContain('In Trash1')

    await act(async () => pile('older')!.click())
    const row = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('snippet 1'))!
    await act(async () => row.click())
    expect(cards()).toContain('earlier Person 1')
    expect(pile('trash')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('never hides an unread message in the Older pile', async () => {
    await open([msg(1, { isRead: false }), msg(2), msg(3), msg(4), msg(5), msg(6)])
    expect(cards()).toContain('earlier Person 1')
    expect(pile('older')?.textContent).toContain('Older1')
  })

  it('does not show a message as the person\'s own because its From says so', async () => {
    const me = { name: 'Me', email: 'a@example.com' }
    const avatar = (): string => container.querySelectorAll<HTMLElement>('[data-message="earlier"] [aria-hidden]')[0].outerHTML
    await open([msg(1, { from: me }), msg(2)])
    expect(avatar()).not.toContain('--accent')
    await open([msg(1, { from: me, isSent: true }), msg(2)])
    expect(avatar()).toContain('--accent')
  })

  it('colors the newest message by account only when there is more than one account', async () => {
    const lead = (): string => container.querySelector<HTMLElement>('[data-message="latest"]')!.outerHTML
    await open([msg(1), msg(2)])
    expect(lead()).toContain('--account-rail-opacity')
    await act(async () => useAppStore.setState({ accounts: [account('a')] }))
    expect(lead()).not.toContain('--account-rail-opacity')
  })
})
