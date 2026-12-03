import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A stand-in mail server connection: records what was opened and lets a test announce mail or drop the line.
const imap = vi.hoisted(() => ({ clients: [] as any[], failConnect: false }))
vi.mock('imapflow', async () => {
  const { EventEmitter: Emitter } = await import('events')
  class ImapFlow extends Emitter {
    opened: string[] = []
    closed = false
    constructor(public options: unknown) {
      super()
      imap.clients.push(this)
    }
    async connect(): Promise<void> {
      if (imap.failConnect) throw new Error('no route')
    }
    async mailboxOpen(path: string): Promise<void> {
      this.opened.push(path)
    }
    close(): void {
      if (this.closed) return
      this.closed = true
      this.emit('close')
    }
  }
  return { ImapFlow }
})

const gmailSyncs = vi.hoisted(() => ({ calls: [] as string[], synced: 0 }))
vi.mock('../src/main/mail/gmail-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/gmail-sync')>()),
  syncGmailAccount: async (account: { id: string }) => {
    gmailSyncs.calls.push(account.id)
    return { synced: gmailSyncs.synced, mode: 'incremental' }
  }
}))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))

import { GlassmailDB } from '../src/main/db/database'
import { watchImapInbox } from '../src/main/mail/imap-sync'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account } from '../src/shared/types'

const secrets = {
  get: (key: string) => (key.startsWith('imap_pass:') ? 'pw' : key.includes('google') ? 'secret' : null),
  has: () => true
} as unknown as SecretStore

const imapAccount = {
  id: 'imap-test',
  provider: 'imap',
  name: 'Test',
  email: 'me@example.com',
  color: '#888888',
  isEnabled: true,
  imapHost: 'mail.example.com'
} as Account

beforeEach(() => {
  vi.useFakeTimers()
  imap.clients = []
  imap.failConnect = false
  gmailSyncs.calls = []
  gmailSyncs.synced = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('IMAP inbox watcher', () => {
  it('opens the Inbox and reports mail the server announces, but not a message being removed', async () => {
    const onNewMail = vi.fn()
    const stop = watchImapInbox(imapAccount, secrets, onNewMail)
    await vi.advanceTimersByTimeAsync(0)
    expect(imap.clients[0].opened).toEqual(['INBOX'])
    expect(onNewMail).not.toHaveBeenCalled()

    imap.clients[0].emit('exists', { path: 'INBOX', count: 11, prevCount: 10 })
    expect(onNewMail).toHaveBeenCalledTimes(1)
    imap.clients[0].emit('exists', { path: 'INBOX', count: 10, prevCount: 11 })
    expect(onNewMail).toHaveBeenCalledTimes(1)
    stop()
  })

  it('reconnects after the line drops and reports once, since mail may have arrived meanwhile', async () => {
    const onNewMail = vi.fn()
    const stop = watchImapInbox(imapAccount, secrets, onNewMail)
    await vi.advanceTimersByTimeAsync(0)
    imap.clients[0].close()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(imap.clients).toHaveLength(2)
    expect(imap.clients[1].opened).toEqual(['INBOX'])
    expect(onNewMail).toHaveBeenCalledTimes(1)
    stop()
  })

  it('keeps trying, more slowly, while the server cannot be reached, and stops for good when told to', async () => {
    imap.failConnect = true
    const stop = watchImapInbox(imapAccount, secrets, vi.fn())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(imap.clients).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(imap.clients).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(imap.clients).toHaveLength(3)

    stop()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(imap.clients).toHaveLength(3)
  })
})

describe('Gmail new-mail check', () => {
  let dir: string
  let db: GlassmailDB
  let manager: SyncManager
  let repaints: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-fast-mail-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({ id: 'gmail-test', provider: 'gmail', name: 'G', email: 'g@example.com', color: '#888888', isEnabled: true } as Account)
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'client-id', gmailCheckSeconds: 5 })
    repaints = 0
    manager = new SyncManager(db, secrets, () => {
      repaints += 1
    })
  })

  afterEach(() => {
    manager.stop()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('asks Gmail on the interval from Settings and follows a change without a restart', async () => {
    manager.startBackgroundLoop()
    await vi.advanceTimersByTimeAsync(1_300)
    gmailSyncs.calls = []

    await vi.advanceTimersByTimeAsync(20_000)
    expect(gmailSyncs.calls).toHaveLength(4)

    db.saveSettings({ ...db.getSettings(), gmailCheckSeconds: 60 })
    await vi.advanceTimersByTimeAsync(5_000)
    gmailSyncs.calls = []
    await vi.advanceTimersByTimeAsync(40_000)
    expect(gmailSyncs.calls).toHaveLength(0)
  })

  it('repaints the window when mail came in, and otherwise at most every 30 seconds', async () => {
    manager.startBackgroundLoop()
    await vi.advanceTimersByTimeAsync(6_000)
    repaints = 0
    gmailSyncs.calls = []

    // Checks at 10, 15, 20 and 25 s find nothing new: the window is left alone
    await vi.advanceTimersByTimeAsync(20_000)
    expect(gmailSyncs.calls).toHaveLength(4)
    expect(repaints).toBe(0)

    gmailSyncs.synced = 1
    await vi.advanceTimersByTimeAsync(5_000)
    expect(repaints).toBe(1)

    // Nothing new again, but 30 s have passed since the last quiet repaint: one more keeps "last synced" current
    gmailSyncs.synced = 0
    await vi.advanceTimersByTimeAsync(5_000)
    expect(repaints).toBe(2)
  })
})
