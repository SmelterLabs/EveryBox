// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { ForwardedFiles } from '../src/main/mail/forwarded-files'
import { parseSendEmailPayload } from '../src/main/security/ipc-input'
import { Composer } from '../src/renderer/src/components/Composer'
import { isSameComposerDraft, useAppStore } from '../src/renderer/src/store/useAppStore'
import { buildReplyComposerState } from '../src/renderer/src/utils/replyHelper'
import type { Account, AppSettings, ComposerAttachment, Message, ThreadDetail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ACCOUNT: Account = {
  id: 'imap-1',
  provider: 'imap',
  name: 'Home',
  email: 'alex@example.com',
  color: '#3b82f6',
  signatureHtml: '',
  isEnabled: true,
  isDemo: false
}

const ORIGINAL: Message = {
  id: 'imap-1|inbox-77',
  accountId: ACCOUNT.id,
  threadId: 'imap-1|t1',
  remoteId: '77',
  from: { name: 'Dana', email: 'dana@example.org' },
  to: [{ name: 'Alex', email: ACCOUNT.email }],
  cc: [],
  bcc: [],
  subject: 'Board meeting',
  snippet: 'Agenda attached',
  bodyText: 'Agenda attached',
  bodyHtml: '<p>Agenda attached</p>',
  date: 1_790_000_000_000,
  isRead: true,
  isStarred: false,
  isDraft: false,
  isSent: false,
  folderRole: 'inbox',
  folderName: 'INBOX',
  labels: [],
  category: 'people',
  hasAttachments: true,
  attachments: [
    { id: 'imap-1|inbox-77|att-0', messageId: 'imap-1|inbox-77', filename: 'agenda.docx', mimeType: 'application/msword', size: 6, isInline: false },
    { id: 'imap-1|inbox-77|att-1', messageId: 'imap-1|inbox-77', filename: 'logo.png', mimeType: 'image/png', size: 3, isInline: true }
  ],
  trackersBlocked: 0
}

const THREAD = {
  id: ORIGINAL.threadId,
  accountId: ACCOUNT.id,
  accountEmail: ACCOUNT.email,
  subject: ORIGINAL.subject,
  messages: [ORIGINAL]
} as unknown as ThreadDetail

const FORWARD_OF = { messageId: ORIGINAL.id, attachmentId: 'imap-1|inbox-77|att-0' }

describe('the composer state of a forward', () => {
  it('carries the attached files and leaves out pictures shown in the text', () => {
    const { attachments } = buildReplyComposerState(THREAD, 'forward')
    expect(attachments).toHaveLength(1)
    expect(attachments![0]).toMatchObject({ filename: 'agenda.docx', size: 6, forwardOf: FORWARD_OF })
    // Attachment ids are unique in the database, and the original still uses its own
    expect(attachments![0].id).not.toBe(FORWARD_OF.attachmentId)
  })

  it('attaches nothing to a reply', () => {
    expect(buildReplyComposerState(THREAD, 'reply').attachments).toBeUndefined()
    expect(buildReplyComposerState(THREAD, 'replyAll').attachments).toBeUndefined()
  })

  it('keeps the source of a file when the window hands the message over', () => {
    const { attachments } = buildReplyComposerState(THREAD, 'forward')
    const parsed = parseSendEmailPayload({ accountId: ACCOUNT.id, to: [], bodyHtml: '', bodyText: '', attachments })
    expect(parsed.attachments![0].forwardOf).toEqual(FORWARD_OF)
    expect(() =>
      parseSendEmailPayload({
        accountId: ACCOUNT.id,
        to: [],
        bodyHtml: '',
        bodyText: '',
        attachments: [{ ...attachments![0], forwardOf: { messageId: 5, attachmentId: 'x' } }]
      })
    ).toThrow(/Forwarded message id/)
  })
})

describe('fetching the files of a forwarded email', () => {
  let dir: string
  let source: string
  let db: GlassmailDB
  const resolve = vi.fn()
  let files: ForwardedFiles
  const attachment = (): ComposerAttachment => buildReplyComposerState(THREAD, 'forward').attachments![0]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-forward-test-'))
    source = join(dir, 'download.tmp')
    writeFileSync(source, 'agenda')
    db = new GlassmailDB(dir)
    db.upsertAccount(ACCOUNT)
    db.upsertMessageAndThread(ORIGINAL, 't1')
    resolve.mockReset().mockResolvedValue({ ok: true, filePath: source })
    files = new ForwardedFiles(db, join(dir, 'forwarded-files'), resolve)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("takes the file from the original's own account and folder", async () => {
    const res = await files.attach([attachment()])
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT.id,
        remoteMessageId: '77',
        folderRole: 'inbox',
        folderName: 'INBOX',
        filename: 'agenda.docx'
      })
    )
    if (!res.ok) throw new Error(res.error)
    expect(readFileSync(res.attachments[0].localPath!, 'utf8')).toBe('agenda')
    expect(await files.holds(res.attachments[0].localPath!)).toBe(true)
    expect(await files.holds(realpathSync(source))).toBe(false)
  })

  it('still has the file when the original is gone before the message leaves', async () => {
    const opening = files.keep(FORWARD_OF)
    const sending = files.attach([attachment()])
    await opening
    expect((await sending).ok).toBe(true)
    db.deleteThreadsPermanently([ORIGINAL.threadId])
    rmSync(source)
    expect((await files.attach([attachment()])).ok).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('says which file is missing instead of leaving it out, and tries again next time', async () => {
    resolve.mockResolvedValueOnce({ ok: false, error: 'Server not reachable.' })
    expect(await files.attach([attachment()])).toEqual({
      ok: false,
      error: 'Could not get "agenda.docx" from the original email: Server not reachable.'
    })
    expect((await files.attach([attachment()])).ok).toBe(true)
  })

  it('leaves picked files and files of a saved draft as they are', async () => {
    const picked: ComposerAttachment = { id: 'p', filename: 'a.pdf', mimeType: 'application/pdf', size: 1, localPath: source }
    const saved: ComposerAttachment = { id: 's', filename: 'b.pdf', mimeType: 'application/pdf', size: 1, remoteMessageId: '9' }
    expect(await files.attach([picked, saved])).toEqual({ ok: true, attachments: [picked, saved] })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('sweeps old files unless a draft or scheduled message holds them', async () => {
    const path = await files.keep(FORWARD_OF)
    const later = Date.now() + 3 * 24 * 60 * 60_000
    await files.sweep()
    expect(existsSync(path)).toBe(true)
    db.authorizeDraftAttachmentPaths('scheduled:1', ACCOUNT.id, [path])
    await files.sweep(later)
    expect(existsSync(path)).toBe(true)
    db.clearDraftAttachmentPaths('scheduled:1')
    await files.sweep(later)
    expect(existsSync(path)).toBe(false)
  })
})

describe('forwarding in the composer', () => {
  let container: HTMLDivElement
  let root: Root
  const glassmail = {
    prepareForwardedFiles: vi.fn(),
    getComposerAutosave: vi.fn(),
    saveComposerAutosave: vi.fn(),
    deleteComposerAutosave: vi.fn(),
    saveDraft: vi.fn(),
    searchContacts: vi.fn()
  }
  const queueSendWithUndo = vi.fn()

  beforeEach(() => {
    glassmail.prepareForwardedFiles.mockReset().mockResolvedValue({ ok: true })
    glassmail.getComposerAutosave.mockReset().mockResolvedValue(null)
    glassmail.saveComposerAutosave.mockReset().mockResolvedValue({ ok: true })
    glassmail.deleteComposerAutosave.mockReset().mockResolvedValue({ ok: true })
    glassmail.saveDraft.mockReset().mockResolvedValue({ ok: false })
    glassmail.searchContacts.mockReset().mockResolvedValue([])
    queueSendWithUndo.mockReset()
    ;(window as unknown as { glassmail: typeof glassmail }).glassmail = glassmail
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    useAppStore.setState({
      accounts: [ACCOUNT],
      settings: { undoSendSeconds: 5, privacy: { blockRemoteImages: true } } as unknown as AppSettings,
      snippets: [],
      toast: null,
      queueSendWithUndo,
      composer: { open: false, minimized: false, sessionId: 0, mode: 'new', accountId: ACCOUNT.id, to: '', cc: '', bcc: '', subject: '', body: '' }
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const open = async (mode: 'reply' | 'forward', to?: string): Promise<void> => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({ ...buildReplyComposerState(THREAD, mode), ...(to ? { to } : {}) })
    })
  }
  const press = async (init: KeyboardEventInit): Promise<void> => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))
    })
  }
  const removeButton = (): HTMLButtonElement | null => container.querySelector('button[aria-label="Remove agenda.docx"]')

  it("lists the original's files, fetches them at once and sends them", async () => {
    await open('forward', 'sam@example.org')
    expect(removeButton()).not.toBeNull()
    expect(glassmail.prepareForwardedFiles).toHaveBeenCalledWith([FORWARD_OF])
    await press({ key: 'Enter', ctrlKey: true })
    expect(queueSendWithUndo).toHaveBeenCalledTimes(1)
    expect(queueSendWithUndo.mock.calls[0][0].attachments).toMatchObject([{ filename: 'agenda.docx', forwardOf: FORWARD_OF }])
  })

  it('does not save a draft of a forward that was opened and closed', async () => {
    await open('forward')
    await press({ key: 'Escape' })
    expect(useAppStore.getState().composer.open).toBe(false)
    expect(glassmail.saveDraft).not.toHaveBeenCalled()
  })

  it('sends without a file the person removed', async () => {
    await open('forward', 'sam@example.org')
    await act(async () => removeButton()!.click())
    await press({ key: 'Enter', ctrlKey: true })
    expect(queueSendWithUndo.mock.calls[0][0].attachments).toEqual([])
  })

  it('brings back unsaved text with the files, which never move to a reply', async () => {
    glassmail.getComposerAutosave.mockResolvedValue({
      accountId: ACCOUNT.id,
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      bodyHtml: '<p>See below</p>',
      bodyText: 'See below',
      attachments: buildReplyComposerState(THREAD, 'forward').attachments,
      updatedAt: 1
    })
    await open('forward')
    expect(container.textContent).toContain('See below')
    expect(container.querySelectorAll('button[aria-label="Remove agenda.docx"]')).toHaveLength(1)
    await act(async () => useAppStore.getState().closeComposer())
    await open('reply')
    expect(container.textContent).toContain('See below')
    expect(removeButton()).toBeNull()
  })

  it('says so when the files cannot be fetched', async () => {
    glassmail.prepareForwardedFiles.mockResolvedValue({ ok: false, error: 'Server not reachable.' })
    await open('forward')
    expect(useAppStore.getState().toast?.message).toContain('Server not reachable.')
  })

  it('returns to the minimized forward when Forward is pressed again', async () => {
    await open('forward')
    expect(isSameComposerDraft(useAppStore.getState().composer, buildReplyComposerState(THREAD, 'forward'))).toBe(true)
  })
})
