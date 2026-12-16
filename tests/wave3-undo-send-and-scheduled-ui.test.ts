// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearLegacyComposerLocalStorage,
  registerComposerDirtyCheck,
  useAppStore
} from '../src/renderer/src/store/useAppStore'
import { ThreadList } from '../src/renderer/src/components/ThreadList'
import type { ScheduledEmail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Step 4 Undo Send safety, failed-send recovery, legacy cleanup & Scheduled UI', () => {
  let sendEmailMock: ReturnType<typeof vi.fn>
  let saveDraftMock: ReturnType<typeof vi.fn>
  let retryScheduledMock: ReturnType<typeof vi.fn>
  let cancelScheduledMock: ReturnType<typeof vi.fn>
  let listFailedMutationsMock: ReturnType<typeof vi.fn>
  let retryRemoteMutationMock: ReturnType<typeof vi.fn>
  let dismissRemoteMutationMock: ReturnType<typeof vi.fn>
  let deleteComposerAutosaveMock: ReturnType<typeof vi.fn>
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    sendEmailMock = vi.fn().mockResolvedValue({ ok: true })
    saveDraftMock = vi.fn().mockResolvedValue({ ok: true, draftId: 'draft-1', draftThreadId: 'acc-1|draft-1' })
    retryScheduledMock = vi.fn().mockResolvedValue({ ok: true })
    cancelScheduledMock = vi.fn().mockResolvedValue({ ok: true })
    listFailedMutationsMock = vi.fn().mockResolvedValue([])
    retryRemoteMutationMock = vi.fn().mockResolvedValue({ ok: true })
    dismissRemoteMutationMock = vi.fn().mockResolvedValue({ ok: true })
    deleteComposerAutosaveMock = vi.fn().mockResolvedValue({ ok: true })

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      sendEmail: sendEmailMock,
      saveDraft: saveDraftMock,
      retryScheduledEmail: retryScheduledMock,
      cancelScheduledEmail: cancelScheduledMock,
      listFailedRemoteMutations: listFailedMutationsMock,
      retryRemoteMutation: retryRemoteMutationMock,
      dismissRemoteMutation: dismissRemoteMutationMock,
      deleteComposerAutosave: deleteComposerAutosaveMock,
      listAccounts: vi.fn().mockResolvedValue([]),
      listWorkspaces: vi.fn().mockResolvedValue([]),
      listFolders: vi.fn().mockResolvedValue([]),
      getMailboxCounts: vi.fn().mockResolvedValue({}),
      listSnippets: vi.fn().mockResolvedValue([]),
      listThreads: vi.fn().mockResolvedValue([]),
      listScheduledEmails: vi.fn().mockResolvedValue([]),
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      listReminders: vi.fn().mockResolvedValue([]),
      listPreDrafts: vi.fn().mockResolvedValue([]),
      listAutopilotRules: vi.fn().mockResolvedValue([]),
      listAutopilotLogs: vi.fn().mockResolvedValue([]),
      listHabitSuggestions: vi.fn().mockResolvedValue([]),
      listSenderProfiles: vi.fn().mockResolvedValue([]),
      listVoiceProfiles: vi.fn().mockResolvedValue([]),
      getThreadAiMetaBatch: vi.fn().mockResolvedValue({}),
      getThread: vi.fn().mockResolvedValue(null)
    }

    registerComposerDirtyCheck(null)
    useAppStore.setState({
      accounts: [],
      folders: [],
      threads: [],
      scheduledEmails: [],
      activeMailbox: 'inbox',
      activeView: 'mail',
      toast: null,
      undoStack: [],
      composer: {
        open: false,
        minimized: false,
        sessionId: 0,
        mode: 'new',
        accountId: '',
        to: '',
        cc: '',
        bcc: '',
        subject: '',
        body: ''
      }
    })
  })

  afterEach(() => {
    registerComposerDirtyCheck(null)
    if (root) {
      act(() => {
        root?.unmount()
      })
      root = null
    }
    container?.remove()
    container = null
    vi.useRealTimers()
  })

  it('flushes pending undo-send emails on beforeunload without double-sending', async () => {
    useAppStore.getState().queueSendWithUndo(
      {
        accountId: 'acc-1',
        to: ['alice@example.org'],
        subject: 'Closing window soon',
        bodyHtml: '<p>Hello</p>',
        bodyText: 'Hello'
      },
      { mode: 'new', accountId: 'acc-1', to: 'alice@example.org', subject: 'Closing window soon', body: 'Hello' },
      5
    )

    expect(sendEmailMock).not.toHaveBeenCalled()

    await useAppStore.getState().flushPendingUndoSends()
    expect(sendEmailMock).toHaveBeenCalledTimes(1)

    // Advancing past the original 5s timer must NOT send a second copy
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('saves failed send to Drafts with an actionable toast instead of clobbering an active dirty Composer', async () => {
    sendEmailMock.mockResolvedValueOnce({ ok: false, error: 'SMTP timeout' })

    // User opens a new dirty composer while the previous send is still in its 5s undo window
    useAppStore.getState().openComposer({
      mode: 'new',
      accountId: 'acc-1',
      to: 'bob@example.net',
      subject: 'Important in-progress email',
      body: 'Do not overwrite this!'
    })
    registerComposerDirtyCheck(() => true)

    useAppStore.getState().queueSendWithUndo(
      {
        accountId: 'acc-1',
        to: ['alice@example.org'],
        subject: 'First email',
        bodyHtml: '<p>First</p>',
        bodyText: 'First'
      },
      { mode: 'new', accountId: 'acc-1', to: 'alice@example.org', subject: 'First email', body: 'First' },
      0
    )

    await vi.waitFor(() => expect(saveDraftMock).toHaveBeenCalledTimes(1))

    // Active dirty Composer was NOT overwritten
    expect(useAppStore.getState().composer.subject).toBe('Important in-progress email')
    expect(useAppStore.getState().composer.body).toBe('Do not overwrite this!')

    // Actionable toast points directly to Drafts
    const toast = useAppStore.getState().toast
    expect(toast?.message).toContain('saved to Drafts')
    expect(toast?.actionLabel).toBe('Open Draft')
  })

  it('clears legacy localStorage composer draft keys without touching unrelated settings', () => {
    localStorage.setItem('everybox:composerDraft:new', '{"bodyText":"legacy"}')
    localStorage.setItem('everybox:composerDraft:reply:t1', '{"bodyText":"legacy2"}')
    localStorage.setItem('everybox:sidebarWidth', '244')

    const removed = clearLegacyComposerLocalStorage()
    expect(removed).toBe(2)
    expect(localStorage.getItem('everybox:composerDraft:new')).toBeNull()
    expect(localStorage.getItem('everybox:composerDraft:reply:t1')).toBeNull()
    expect(localStorage.getItem('everybox:sidebarWidth')).toBe('244')
    localStorage.removeItem('everybox:sidebarWidth')
  })

  it('surfaces failed scheduled emails in ThreadList Scheduled view with Failed badge and 1-click Retry', async () => {
    const failedEmail: ScheduledEmail = {
      id: 'sched-failed-1',
      accountId: 'acc-1',
      to: ['recipient@example.org'],
      cc: [],
      bcc: [],
      subject: 'Quarterly Report',
      bodyHtml: '<p>Attached</p>',
      bodyText: 'Attached',
      sendAt: Date.now() - 60_000,
      status: 'failed',
      error: 'Gmail authorization expired.'
    }

    useAppStore.setState({
      activeMailbox: 'scheduled',
      scheduledEmails: [failedEmail]
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(React.createElement(ThreadList, { width: 360 }))
    })

    expect(container.textContent).toContain('Quarterly Report')
    expect(container.textContent).toContain('Failed')
    expect(container.textContent).toContain('Gmail authorization expired.')

    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Retry')
    expect(retryBtn).toBeTruthy()

    await act(async () => {
      retryBtn!.click()
    })

    expect(retryScheduledMock).toHaveBeenCalledWith('sched-failed-1')
  })

  it('surfaces failed outbox mutations in store state and wires retry and dismiss actions', async () => {
    const failedMutation = {
      id: 'mut-1',
      accountId: 'acc-1',
      threadId: 'acc-1|t-1',
      action: 'archive',
      status: 'failed',
      attempts: 1,
      nextRetryAt: 0,
      lastError: 'Gmail authorization expired. Please reconnect account.',
      errorKind: 'auth',
      createdAt: Date.now() - 5000,
      updatedAt: Date.now()
    }
    listFailedMutationsMock.mockResolvedValueOnce([failedMutation])

    await useAppStore.getState().refreshAll()
    expect(useAppStore.getState().failedRemoteMutations).toHaveLength(1)
    expect(useAppStore.getState().failedRemoteMutations[0].lastError).toContain('authorization expired')

    listFailedMutationsMock.mockResolvedValueOnce([])
    await useAppStore.getState().retryFailedRemoteMutation('mut-1')
    expect(retryRemoteMutationMock).toHaveBeenCalledWith('mut-1')
    expect(useAppStore.getState().failedRemoteMutations).toHaveLength(0)

    await useAppStore.getState().dismissFailedRemoteMutation('mut-1')
    expect(dismissRemoteMutationMock).toHaveBeenCalledWith('mut-1')
  })

  it('keeps autosave (and its restored attachment authorization) intact until sendEmail succeeds', async () => {
    const callOrder: string[] = []
    sendEmailMock.mockImplementationOnce(async () => {
      callOrder.push('sendEmail')
      return { ok: true }
    })
    deleteComposerAutosaveMock.mockImplementationOnce(async () => {
      callOrder.push('deleteComposerAutosave')
      return { ok: true }
    })

    useAppStore.getState().queueSendWithUndo(
      {
        accountId: 'acc-1',
        to: ['alice@example.org'],
        subject: 'Restored draft with attachment',
        bodyHtml: '<p>Attached</p>',
        bodyText: 'Attached',
        attachments: [{ id: 'a1', filename: 'file.pdf', mimeType: 'application/pdf', size: 100, localPath: '/tmp/file.pdf' }]
      },
      { mode: 'new', accountId: 'acc-1', to: 'alice@example.org', subject: 'Restored draft with attachment', body: 'Attached' },
      0,
      'new'
    )

    await vi.waitFor(() => expect(deleteComposerAutosaveMock).toHaveBeenCalledWith('new'))
    expect(callOrder).toEqual(['sendEmail', 'deleteComposerAutosave'])
  })
})
