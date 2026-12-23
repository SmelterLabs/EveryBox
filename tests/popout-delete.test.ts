// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeThreadWindowAfterDelete } from '../src/main/popout-delete'
import { App } from '../src/renderer/src/App'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, Folder, Message, ThreadDetail, ThreadPreDraft } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ACCOUNT: Account = {
  id: 'acc-1',
  provider: 'imap',
  name: 'Studio',
  email: 'alex@example.com',
  color: '#3b82f6',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle'
}

const SETTINGS = {
  theme: 'dark',
  uiTheme: 'everybox',
  undoSendSeconds: 5,
  ai: { provider: 'unconfigured' },
  privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] },
  mcp: { enabled: false, allowMutations: false, hiddenAccountIds: [], hiddenFolders: [], hiddenSenders: [] }
} as unknown as AppSettings

function makeMessage(id: string): Message {
  return {
    id,
    accountId: 'acc-1',
    threadId: 't-1',
    remoteId: `remote-${id}`,
    from: { name: 'Jordan Lee', email: 'jordan@example.com' },
    to: [{ name: 'Alex', email: 'alex@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Project plan',
    snippet: 'Snippet',
    bodyText: 'Body',
    bodyHtml: '<p>Body</p>',
    date: 1_700_000_000_000,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'custom',
    folderName: 'Projects/Alpha',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0
  }
}

function makeThread(overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  return {
    id: 't-1',
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountEmail: 'alex@example.com',
    subject: 'Project plan',
    snippet: 'Snippet',
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    lastMessageAt: 1_700_000_000_000,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'custom',
    folderName: 'Projects/Alpha',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    messages: [makeMessage('m-1')],
    ...overrides
  }
}

const PRE_DRAFT = {
  threadId: 't-1',
  accountId: 'acc-1',
  subject: 'Re: Project plan',
  body: 'Suggested reply',
  providerLabel: 'Local AI',
  createdAt: 1,
  status: 'ready'
} as unknown as ThreadPreDraft

const ORIGINAL_FOLDER = { id: 't-1', folderRole: 'custom', folderName: 'Projects/Alpha' }

function installApi(overrides: Record<string, unknown> = {}) {
  const target: Record<string, unknown> = {
    systemLocale: 'en-US',
    getSettings: vi.fn(async () => SETTINGS),
    moveThreads: vi.fn(async () => ({ ok: true })),
    deleteThreadsPermanently: vi.fn(async () => ({ ok: true })),
    closeThreadWindowAfterDelete: vi.fn(async () => ({ ok: true })),
    getThread: vi.fn(async () => makeThread()),
    sendEmail: vi.fn(async () => ({ ok: true })),
    ...overrides
  }
  const api = new Proxy(target, {
    get(t, prop: string) {
      if (!(prop in t)) {
        t[prop] = prop.startsWith('on')
          ? vi.fn(() => () => undefined)
          : vi.fn(async () => (prop.startsWith('list') ? [] : null))
      }
      return t[prop]
    }
  })
  ;(window as unknown as { glassmail: unknown }).glassmail = api
  return api as unknown as Record<string, ReturnType<typeof vi.fn>>
}

describe('deleting from a pop-out window', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAppStore.getState().clearToast()
    useAppStore.setState(initialState, true)
    vi.useRealTimers()
  })

  async function openPopout(thread: ThreadDetail = makeThread()): Promise<void> {
    useAppStore.setState({ settings: SETTINGS, accounts: [ACCOUNT], selectedThreadId: 't-1', selectedThread: thread })
    useAppStore.setState({ selectThread: vi.fn(async () => undefined) })
    await act(async () => root.render(React.createElement(PopoutThreadWindow, { threadId: 't-1' })))
  }
  const press = (key: string, init: KeyboardEventInit = {}) =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }))
    })
  const clickDelete = () =>
    act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!.click())

  it('closes after the toolbar button moved the email to Trash, handing over its original folder', async () => {
    let accept!: (v: { ok: boolean }) => void
    const api = installApi({ moveThreads: vi.fn(() => new Promise((r) => (accept = r))) })
    await openPopout()
    await clickDelete()
    expect(api.moveThreads).toHaveBeenCalledWith(['t-1'], 'trash', 'Trash')
    // Not before the main process accepted it, and a second press does not delete twice
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    await clickDelete()
    expect(api.moveThreads).toHaveBeenCalledTimes(1)
    await act(async () => accept({ ok: true }))
    expect(api.closeThreadWindowAfterDelete).toHaveBeenCalledExactlyOnceWith(ORIGINAL_FOLDER)
    expect(useAppStore.getState().toast).toBeNull()
  })

  it('closes for the delete shortcut', async () => {
    const api = installApi()
    await openPopout()
    await press('Delete')
    expect(api.closeThreadWindowAfterDelete).toHaveBeenCalledWith(ORIGINAL_FOLDER)
  })

  it.each([
    ['is refused', vi.fn(async () => ({ ok: false }))],
    ['throws', vi.fn(async () => Promise.reject(new Error('database is locked')))]
  ])('stays open with an error when the delete %s', async (_, moveThreads) => {
    const api = installApi({ moveThreads })
    await openPopout()
    await clickDelete()
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast).toMatchObject({ message: 'Could not delete this email. Try again.' })
    expect(useAppStore.getState().toast?.undo).toBeUndefined()
  })

  it('closes after a confirmed permanent delete without offering Undo, and stays open when declined', async () => {
    const api = installApi({ deleteThreadsPermanently: vi.fn(async () => ({ ok: false })) })
    await openPopout()
    await act(async () => useAppStore.getState().deletePopoutThread({ permanent: true }))
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast).toBeNull()

    api.deleteThreadsPermanently.mockResolvedValue({ ok: true })
    await act(async () => useAppStore.getState().deletePopoutThread({ permanent: true }))
    expect(api.closeThreadWindowAfterDelete).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(api.moveThreads).not.toHaveBeenCalled()
  })

  it('asks before deleting a conversation that is already in Trash', async () => {
    const api = installApi()
    await openPopout(makeThread({ folderRole: 'trash', folderName: 'Trash' }))
    await clickDelete()
    expect(api.deleteThreadsPermanently).toHaveBeenCalledWith(['t-1'])
    expect(api.moveThreads).not.toHaveBeenCalled()
  })

  it.each([false, true])('stays open with Undo while a composer is open (minimized: %s)', async (minimized) => {
    const api = installApi()
    await openPopout()
    await act(async () => {
      useAppStore.getState().openComposer({ mode: 'reply', replyToThreadId: 't-1', body: 'Half a reply' })
      if (minimized) useAppStore.getState().minimizeComposer()
    })
    await act(async () => useAppStore.getState().deletePopoutThread())
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().composer.open).toBe(true)
    expect(useAppStore.getState().toast?.message).toBe('Deleted email')

    await act(async () => void (await useAppStore.getState().performUndo()))
    expect(api.moveThreads).toHaveBeenLastCalledWith(['t-1'], 'custom', 'Projects/Alpha', true)
  })

  it('stays open over an edited inline reply, but not over an untouched suggestion', async () => {
    const api = installApi({ listPreDrafts: vi.fn(async () => [PRE_DRAFT]) })
    await openPopout()
    const box = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit AI reply draft"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'My own words')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await clickDelete()
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toBe('Deleted email')
    expect(box.value).toBe('My own words')

    // A permanent delete would take the text with it, so it is not even asked about
    await act(async () => useAppStore.getState().deletePopoutThread({ permanent: true }))
    expect(api.deleteThreadsPermanently).not.toHaveBeenCalled()

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Suggested reply')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await clickDelete()
    expect(api.closeThreadWindowAfterDelete).toHaveBeenCalledTimes(1)
  })

  it('stays open while a reply is counting down to send', async () => {
    const api = installApi()
    await openPopout()
    await act(async () => {
      useAppStore.getState().queueSendWithUndo(
        { accountId: 'acc-1', to: ['jordan@example.com'], subject: 'Re', bodyHtml: '', bodyText: 'Hi' } as never,
        {},
        30
      )
    })
    await clickDelete()
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(api.sendEmail).not.toHaveBeenCalled()

    await act(async () => useAppStore.getState().flushPendingUndoSends())
    await clickDelete()
    expect(api.closeThreadWindowAfterDelete).toHaveBeenCalledTimes(1)
  })

  it('shows the Undo toast in the main window, where Undo restores the original folder', async () => {
    let announce!: (deleted: unknown) => void
    const api = installApi({
      onPopoutThreadDeleted: vi.fn((cb) => {
        announce = cb
        return () => undefined
      })
    })
    useAppStore.setState({
      settings: SETTINGS,
      accounts: [ACCOUNT],
      bootstrap: vi.fn(async () => undefined),
      refreshAll: vi.fn(async () => undefined),
      checkForUpdates: vi.fn(async () => null)
    })
    await act(async () => root.render(React.createElement(App)))
    await act(async () => announce(ORIGINAL_FOLDER))
    expect(useAppStore.getState().toast).toMatchObject({ message: 'Deleted email', durationMs: 5000 })
    await act(async () => void (await useAppStore.getState().performUndo()))
    expect(api.moveThreads).toHaveBeenCalledExactlyOnceWith(['t-1'], 'custom', 'Projects/Alpha', true)
  })

  it('leaves a delete in the main window as it was: no window is asked to close', async () => {
    const api = installApi()
    const thread = makeThread()
    useAppStore.setState({ settings: SETTINGS, accounts: [ACCOUNT], threads: [thread], visibleThreadIds: ['t-1'] })
    await useAppStore.getState().trashThreads(['t-1'])
    expect(api.moveThreads).toHaveBeenCalledWith(['t-1'], 'trash', 'Trash')
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast).toMatchObject({ message: 'Deleted email', durationMs: 5000 })
    expect(useAppStore.getState().toast?.undo).toBeTypeOf('function')
  })
})

describe('closeThreadWindowAfterDelete (main process)', () => {
  const allowedRoles = new Set<Folder['role']>(['inbox', 'custom'])
  function setup() {
    const order: string[] = []
    const popout = { isDestroyed: () => false, close: vi.fn(() => order.push('close')), webContents: {} }
    const mainWindow = {
      isDestroyed: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      webContents: { send: vi.fn(() => order.push('send')) }
    }
    return { order, popout, mainWindow, threadWindows: new Map([['t-1', popout]]) }
  }

  it('hands the original folder to the main window before closing, without raising it', () => {
    const { order, popout, mainWindow, threadWindows } = setup()
    const ok = closeThreadWindowAfterDelete({
      threadWindows, mainWindow, sender: popout.webContents, deleted: ORIGINAL_FOLDER, allowedRoles
    })
    expect(ok).toBe(true)
    expect(order).toEqual(['send', 'close'])
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('glassmail:popout-thread-deleted', ORIGINAL_FOLDER)
    expect(mainWindow.show).not.toHaveBeenCalled()
    expect(mainWindow.focus).not.toHaveBeenCalled()
    expect(mainWindow.restore).not.toHaveBeenCalled()
  })

  it('still closes with no main window, and after a permanent delete', () => {
    const { popout, mainWindow, threadWindows } = setup()
    const base = { threadWindows, sender: popout.webContents, allowedRoles }
    expect(closeThreadWindowAfterDelete({ ...base, mainWindow: null, deleted: ORIGINAL_FOLDER })).toBe(true)
    expect(closeThreadWindowAfterDelete({ ...base, mainWindow, deleted: undefined })).toBe(true)
    expect(popout.close).toHaveBeenCalledTimes(2)
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
  })

  it('ignores a caller that is not a pop-out, and a folder for another conversation or of an unknown kind', () => {
    const { popout, mainWindow, threadWindows } = setup()
    const base = { threadWindows, mainWindow, allowedRoles }
    expect(closeThreadWindowAfterDelete({ ...base, sender: mainWindow.webContents, deleted: ORIGINAL_FOLDER })).toBe(false)
    expect(popout.close).not.toHaveBeenCalled()
    for (const deleted of [{ ...ORIGINAL_FOLDER, id: 't-2' }, { ...ORIGINAL_FOLDER, folderRole: 'nope' }, 'text']) {
      closeThreadWindowAfterDelete({ ...base, sender: popout.webContents, deleted })
    }
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
  })
})
