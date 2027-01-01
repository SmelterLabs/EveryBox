// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SenderRule } from '../packages/shared/src/sender-rules'
import { SenderRulesList } from '../src/renderer/src/components/settings/SenderRulesList'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { spamActionFor } from '../src/renderer/src/utils/spamAction'

const rule = (sender: string, extra: Partial<SenderRule> = {}): SenderRule => ({ sender, action: 'block', since: 1, ...extra })
const moved = [{ id: 'm1', threadId: 't1', folderRole: 'inbox', folderName: 'Inbox' }]
const initial = useAppStore.getState()
let api: Record<string, ReturnType<typeof vi.fn>>

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  api = {
    markSpam: vi.fn(async () => ({ ok: true, change: { added: [rule('shop.example')], removed: [] }, moved })),
    undoSpam: vi.fn(async () => ({ ok: true })),
    moveThreads: vi.fn(async () => ({ ok: true })),
    getMailboxCounts: vi.fn(async () => ({})),
    listThreads: vi.fn(async () => []),
    listAccounts: vi.fn(async () => []),
    listFolders: vi.fn(async () => [])
  }
  ;(window as unknown as { glassmail: unknown }).glassmail = api
})
afterEach(() => useAppStore.setState(initial, true))

describe('the Spam button', () => {
  it('offers the other way round in Junk, and nothing for the person’s own mail', () => {
    expect(spamActionFor([{ folderRole: 'inbox' }, { folderRole: 'junk' }])).toMatchObject({ spam: true, label: 'Spam' })
    expect(spamActionFor([{ folderRole: 'junk' }])).toMatchObject({ spam: false, label: 'Not spam' })
    expect(spamActionFor([{ folderRole: 'sent' }])).toBeUndefined()
    expect(spamActionFor([])).toBeUndefined()
  })

  it('takes the mail off the list, says who is blocked, and undoes mail and sender together', async () => {
    const thread = { id: 't1', accountId: 'a', folderRole: 'inbox', folderName: 'Inbox', isRead: true, subject: 'Deal' }
    useAppStore.setState({ threads: [thread] as never, visibleThreadIds: ['t1'], activeMailbox: 'inbox' })
    await act(() => useAppStore.getState().markSpam(['t1'], true))
    expect(useAppStore.getState().threads).toEqual([])
    expect(api.moveThreads).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toBe('Moved conversation to Junk. New mail from shop.example goes there too.')
    await act(async () => useAppStore.getState().performUndo())
    expect(api.undoSpam).toHaveBeenCalledWith(moved, { added: [rule('shop.example')], removed: [] }, true)
  })
})

describe('the list in Settings', () => {
  let root: Root
  let box: HTMLElement
  beforeEach(() => {
    box = document.body.appendChild(document.createElement('div'))
    root = createRoot(box)
  })
  afterEach(() => {
    act(() => root.unmount())
    box.remove()
  })

  it('says what happens to each sender and removes one', async () => {
    const list = [rule('shop.example'), rule('bank.example', { forgedOnly: true }), rule('friend.example', { action: 'allow' })]
    api.listSenderRules = vi.fn(async () => list)
    api.removeSenderRule = vi.fn(async (sender: string) => list.filter((r) => r.sender !== sender))
    await act(async () => root.render(React.createElement(SenderRulesList)))
    const rows = () => [...box.querySelectorAll('li')].map((li) => li.textContent)
    expect(rows()).toEqual([
      'friend.exampleProven mail stays out of JunkRemove',
      'bank.exampleForged mail goes to JunkRemove',
      'shop.exampleGoes to JunkRemove'
    ])
    await act(async () => box.querySelector<HTMLButtonElement>('[aria-label="Remove bank.example from spam senders"]')!.click())
    expect(api.removeSenderRule).toHaveBeenCalledWith('bank.example')
    expect(rows()).toHaveLength(2)
  })
})
