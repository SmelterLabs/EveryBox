// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message, SendEmailPayload } from '../src/shared/types'

const outlook = vi.hoisted(() => ({
  sends: 0,
  error: null as Error | null,
  onSync: null as null | ((db: import('../src/main/db/database').GlassmailDB) => void)
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()),
  sendOrSaveOutlookComMessage: async () => {
    outlook.sends += 1
    if (outlook.error) throw outlook.error
    return { ok: true }
  },
  syncOutlookComAccount: async (_: unknown, db: import('../src/main/db/database').GlassmailDB) => {
    outlook.onSync?.(db)
    return { synced: 0 }
  }
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { SyncManager } = await import('../src/main/mail/sync-manager')
const { MaybeSentError } = await import('../src/main/mail/rfc822-builder')
const { isAutosaveBeingSent, registerComposerDirtyCheck, useAppStore } = await import(
  '../src/renderer/src/store/useAppStore'
)

const payload: SendEmailPayload = {
  accountId: 'a',
  to: ['Dana <Dana@example.com>'],
  subject: 'Re: Gift card',
  bodyHtml: '<p>Thanks</p>',
  bodyText: 'Thanks'
}

const sentCopy = (id: string, patch: Partial<Message> = {}): Message =>
  ({
    id: `a|${id}`,
    accountId: 'a',
    threadId: `a|t-${id}`,
    remoteId: id,
    from: { name: 'Me', email: 'me@example.com' },
    to: [{ name: 'Dana', email: 'dana@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Re: Gift card',
    snippet: 'Thanks',
    bodyText: 'Thanks',
    bodyHtml: '<p>Thanks</p>',
    date: Date.now(),
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: true,
    folderRole: 'sent',
    folderName: 'Sent',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...patch
  }) as Message

describe('a send that got no answer', () => {
  let dir: string
  let db: InstanceType<typeof GlassmailDB>
  let manager: InstanceType<typeof SyncManager>

  beforeEach(() => {
    vi.useFakeTimers()
    outlook.sends = 0
    outlook.error = new MaybeSentError(new Error('Classic Outlook did not finish within 90 seconds.'))
    outlook.onSync = null
    dir = mkdtempSync(join(tmpdir(), 'everybox-uncertain-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'a',
      provider: 'outlook-local',
      name: 'Me',
      email: 'me@example.com',
      color: '#000000',
      isEnabled: true
    } as Account)
    manager = new SyncManager(db, { get: () => null, has: () => false } as never, () => undefined)
  })

  afterEach(() => {
    manager.stop()
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  const send = async (): Promise<{ ok: boolean; maybeSent?: boolean }> => {
    const result = manager.sendEmail(payload, { confirm: true })
    await vi.advanceTimersByTimeAsync(60_000)
    return result
  }
  const syncBrings = (m: Message): void => {
    outlook.onSync = (d) => d.upsertMessageAndThread(m, m.threadId.split('|')[1])
  }

  it('is reported as sent when the message turns up in Sent, and is not sent twice', async () => {
    syncBrings(sentCopy('new'))
    expect(await send()).toEqual({ ok: true })
    expect(outlook.sends).toBe(1)
  })

  it('stays uncertain when Sent holds only an earlier, or a different, message', async () => {
    const earlier = sentCopy('earlier')
    db.upsertMessageAndThread(earlier, 't-earlier')
    syncBrings(sentCopy('other', { to: [{ name: 'Lee', email: 'lee@example.com' }] }))
    expect(await send()).toMatchObject({ ok: false, maybeSent: true })
  })

  it('a plain failure is reported at once, without looking in Sent', async () => {
    outlook.error = new Error('No Outlook account sends as this address.')
    const synced = vi.fn()
    outlook.onSync = synced
    expect(await manager.sendEmail(payload, { confirm: true })).toMatchObject({ ok: false })
    expect(synced).not.toHaveBeenCalled()
  })
})

describe('the text of a message on its way out', () => {
  const restore = { mode: 'reply' as const, accountId: 'a', to: 'dana@example.com', subject: 'Re: Gift card', body: 'Thanks' }
  let finishSend: (result: { ok: boolean; maybeSent?: boolean; error?: string }) => void
  let deleteAutosave: ReturnType<typeof vi.fn>
  let savedAt: number

  beforeEach(() => {
    savedAt = Date.now() - 1000
    deleteAutosave = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      sendEmail: vi.fn(() => new Promise((resolve) => (finishSend = resolve))),
      getComposerAutosave: vi.fn(async () => ({ updatedAt: savedAt })),
      deleteComposerAutosave: deleteAutosave
    }
    registerComposerDirtyCheck(null)
    useAppStore.setState({ refreshAll: async () => undefined, toast: null, undoStack: [] })
    useAppStore.getState().closeComposer()
  })

  it('is not restored as unfinished work while the send is under way, and is cleared after it', async () => {
    useAppStore.getState().queueSendWithUndo(payload, restore, 0, 'reply:t')
    expect(isAutosaveBeingSent('reply:t')).toBe(true)
    finishSend({ ok: true })
    await vi.waitFor(() => expect(isAutosaveBeingSent('reply:t')).toBe(false))
    expect(deleteAutosave).toHaveBeenCalledWith('reply:t')
  })

  it('keeps the text of a new message begun while the last one was going out', async () => {
    useAppStore.getState().queueSendWithUndo(payload, restore, 0, 'new')
    savedAt = Date.now() + 1000
    finishSend({ ok: true })
    await vi.waitFor(() => expect(isAutosaveBeingSent('new')).toBe(false))
    expect(deleteAutosave).not.toHaveBeenCalled()
  })

  it('comes back when the send is undone', async () => {
    useAppStore.getState().queueSendWithUndo(payload, restore, 5, 'reply:t')
    await useAppStore.getState().performUndo()
    expect(isAutosaveBeingSent('reply:t')).toBe(false)
    expect(useAppStore.getState().composer).toMatchObject({ open: true, body: 'Thanks' })
  })
})
