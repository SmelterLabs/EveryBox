import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { simpleParser } from 'mailparser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import * as imapSync from '../src/main/mail/imap-sync'
import { buildRfc822FromMessage } from '../src/main/mail/rfc822-builder'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'

vi.mock('../src/main/mail/imap-sync', async (original) => ({
  ...(await original<typeof import('../src/main/mail/imap-sync')>()),
  fetchImapRawMessage: vi.fn(async () => null),
  appendImapRawMessage: vi.fn(async () => ({ ok: true })),
  syncImapAccount: vi.fn(async () => ({ synced: 0 })),
  mutateImapMessages: vi.fn(async () => new Map())
}))

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-xmove-'))
  tempDirs.push(dir)
  return dir
}

function makeMemorySecrets(): SecretStore {
  const store = new Map<string, string>()
  return {
    get: (k: string) => store.get(k) ?? null,
    set: (k: string, v: string) => {
      store.set(k, v)
    },
    delete: (k: string) => {
      store.delete(k)
    },
    has: (k: string) => store.has(k)
  } as unknown as SecretStore
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race on Windows
    }
  }
})

describe('buildRfc822FromMessage', () => {
  it('builds a valid RFC 822 buffer preserving headers, body, and attachments', async () => {
    const date = new Date('2026-06-15T14:30:00.000Z').getTime()
    const raw = await buildRfc822FromMessage(
      {
        from: { name: 'Alice Sender', email: 'alice@example.com' },
        to: [{ name: 'Bob Recipient', email: 'bob@example.org' }],
        cc: [{ name: 'Carol Copy', email: 'carol@example.net' }],
        subject: 'Project kickoff notes',
        date,
        bodyText: 'Hello team, see attached notes.',
        bodyHtml: '<p>Hello team, see <strong>attached</strong> notes.</p>',
        messageIdHeader: '<msg-123@example.com>',
        inReplyTo: '<prev-122@example.com>',
        references: '<prev-122@example.com>'
      },
      [
        {
          filename: 'notes.txt',
          content: Buffer.from('Quarterly roadmap', 'utf8'),
          contentType: 'text/plain'
        }
      ]
    )

    expect(Buffer.isBuffer(raw)).toBe(true)
    const parsed = await simpleParser(raw)
    expect(parsed.subject).toBe('Project kickoff notes')
    expect(parsed.from?.value[0]?.address).toBe('alice@example.com')
    expect(parsed.messageId).toBe('<msg-123@example.com>')
    expect(parsed.inReplyTo).toBe('<prev-122@example.com>')
    expect(parsed.text).toContain('Hello team, see attached notes.')
    expect(parsed.html).toContain('<strong>attached</strong>')
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0]?.filename).toBe('notes.txt')
    expect(parsed.attachments[0]?.content.toString('utf8')).toBe('Quarterly roadmap')
  })
})

describe('SyncManager.moveThreadsToAccount', () => {
  it('returns an explicit error when destination account is missing or outlook-local', async () => {
    const db = new GlassmailDB(makeTempDir())
    const syncManager = new SyncManager(db, makeMemorySecrets(), () => {})

    const missing = await syncManager.moveThreadsToAccount(['t1'], 'no-such-account', 'inbox')
    expect(missing.ok).toBe(false)
    expect(missing.movedThreads).toBe(0)
    expect(missing.error).toMatch(/not found/i)

    db.upsertAccount({
      id: 'acc-outlook',
      provider: 'outlook-local',
      name: 'Classic Outlook',
      email: 'user@example.com',
      color: '#0078D4',
      signatureHtml: '',
      isEnabled: true
    })

    const unsupported = await syncManager.moveThreadsToAccount(['t1'], 'acc-outlook', 'inbox')
    expect(unsupported.ok).toBe(false)
    expect(unsupported.movedThreads).toBe(0)
    expect(unsupported.error).toMatch(/Classic Outlook/i)
  })

  it('refuses moving between demo and live accounts without losing source mail', async () => {
    const db = new GlassmailDB(makeTempDir())
    const syncManager = new SyncManager(db, makeMemorySecrets(), () => {})

    db.upsertAccount({
      id: 'acc-demo',
      provider: 'imap',
      name: 'Demo',
      email: 'demo@example.com',
      color: '#6366F1',
      signatureHtml: '',
      isEnabled: true,
      isDemo: true
    })
    db.upsertAccount({
      id: 'acc-live',
      provider: 'imap',
      name: 'Work',
      email: 'work@example.org',
      color: '#10B981',
      signatureHtml: '',
      isEnabled: true
    })

    const now = Date.now()
    db.upsertMessageAndThread(
      {
        id: 'msg-demo-1',
        threadId: 'thread-demo-1',
        accountId: 'acc-demo',
        remoteId: 'rm-1',
        subject: 'Demo email',
        from: { name: 'Someone', email: 'someone@example.com' },
        to: [{ name: 'Demo', email: 'demo@example.com' }],
        cc: [],
        bcc: [],
        date: now,
        snippet: 'Hello',
        bodyText: 'Hello',
        bodyHtml: '<p>Hello</p>',
        isRead: false,
        isStarred: false,
        isSent: false,
        isDraft: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: [],
        category: 'people',
        attachments: [],
        hasTrackingPixels: false
      },
      'rt-1'
    )

    const threads = db.listThreads({ mailbox: 'inbox', accountIds: ['acc-demo'] })
    expect(threads).toHaveLength(1)

    const res = await syncManager.moveThreadsToAccount([threads[0].id], 'acc-live', 'inbox')
    expect(res.ok).toBe(false)
    expect(res.movedThreads).toBe(0)
    expect(res.error).toMatch(/demo/i)

    // Source thread must remain untouched in Inbox
    const stillInInbox = db.listThreads({ mailbox: 'inbox', accountIds: ['acc-demo'] })
    expect(stillInInbox).toHaveLength(1)
  })

  it('copies every message of the conversation before any of it goes to Trash', async () => {
    const db = new GlassmailDB(makeTempDir())
    for (const id of ['src', 'dst']) {
      db.upsertAccount({ id, provider: 'imap', name: id, email: `${id}@example.com`, color: '#6366F1', signatureHtml: '', isEnabled: true })
    }
    const store = (uid: string, folderRole: 'inbox' | 'archive', bodyText: string) =>
      db.upsertMessageAndThread(
        {
          id: `src|${folderRole}-${uid}`, threadId: 'src|t', accountId: 'src', remoteId: uid, messageIdHeader: '<quote@example.org>', subject: 'Quote',
          from: { name: 'Vendor', email: 'vendor@example.org' }, to: [], cc: [], bcc: [], date: Date.now(), snippet: '', bodyText, bodyHtml: '',
          isRead: true, isStarred: false, isSent: false, isDraft: false, folderRole, folderName: folderRole, labels: [], category: 'people',
          hasAttachments: false, attachments: []
        },
        't'
      )
    store('1', 'archive', 'Price: 100')
    store('2', 'inbox', 'Price: 900, and a much longer text')
    store('3', 'inbox', 'Price: 100')
    const res = await new SyncManager(db, makeMemorySecrets(), () => {}).moveThreadsToAccount(['src|t'], 'dst', 'inbox')
    expect(res).toMatchObject({ ok: true, movedMessages: 2 })
    const copied = vi.mocked(imapSync.appendImapRawMessage).mock.calls.map((c) => c[2].raw.toString())
    expect(copied).toHaveLength(2)
    expect(copied.some((raw) => raw.includes('Price: 100'))).toBe(true)
    expect(copied.some((raw) => raw.includes('Price: 900'))).toBe(true)
  })
})
