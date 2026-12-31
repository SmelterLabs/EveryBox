// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { GlassmailDB } from '../src/main/db/database'
import { learnAuthServerOverTime } from '../packages/shared/src/sender-verification'
import { editConnectedAccount } from '../src/main/mail/account-edit'
import {
  getImapFolderSyncState,
  getImapServerEpoch,
  setImapFolderSyncState,
  syncImapAccountWithClient
} from '../src/main/mail/imap-sync'
import type { SecretStore } from '../src/main/security/secrets'
import { AccountsTab } from '../src/renderer/src/components/settings/AccountsTab'
import { Sidebar } from '../src/renderer/src/components/Sidebar'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeMemorySecrets(initial: Record<string, string> = {}): SecretStore {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get: (k: string) => map.get(k) ?? null,
    has: (k: string) => map.has(k),
    set: (k: string, v: string) => {
      map.set(k, v)
    },
    trySet: (k: string, v: string) => {
      map.set(k, v)
      return { ok: true as const }
    },
    delete: (k: string) => {
      map.delete(k)
    }
  } as unknown as SecretStore
}

function makeImapAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'imap-1',
    provider: 'imap',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3b82f6',
    icon: 'none',
    signatureHtml: '<p>Best,<br/>Alex</p>',
    isEnabled: true,
    isDemo: false,
    imapHost: 'imap.old.example',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.old.example',
    smtpPort: 465,
    smtpSecure: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

function makeRawMail(subject: string, messageId: string, body: string): Buffer {
  return Buffer.from(
    [
      'From: Sam <sam@sender.example>',
      'To: Alex <alex@example.com>',
      `Subject: ${subject}`,
      `Message-ID: ${messageId}`,
      'Date: Tue, 15 Dec 2026 12:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body
    ].join('\r\n'),
    'utf8'
  )
}

function setInputValue(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().includes(text))
}

describe('main-process editConnectedAccount: testing, confirmation, and UIDVALIDITY preservation', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-edit-account-'))
    db = new GlassmailDB(dir)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps old working settings untouched when incoming server check fails, and never offers Save anyway', async () => {
    const acc = makeImapAccount()
    db.upsertAccount(acc)
    const secrets = makeMemorySecrets({ 'imap_pass:imap-1': 'good-old-pass' })
    const testImap = vi.fn().mockResolvedValue({ ok: false, error: 'AUTHENTICATIONFAILED' })
    const verifySmtp = vi.fn().mockResolvedValue({ ok: true as const })

    const res = await editConnectedAccount(
      {
        accountId: acc.id,
        name: 'Renamed',
        password: 'wrong-new-password',
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: acc.smtpHost,
        smtpPort: 465,
        smtpSecure: true
      },
      { db, secrets, confirm: async () => true, testImap, verifySmtp }
    )

    expect(res.ok).toBe(false)
    expect(res.failedPart).toBe('incoming')
    expect(res.canSaveAnyway).toBe(false)
    expect(res.error).toContain('Incoming server (IMAP)')
    // Neither DB nor secret changed; outgoing check did not even run after incoming failed
    expect(verifySmtp).not.toHaveBeenCalled()
    expect(db.getAccount(acc.id)?.name).toBe('Work Mail')
    expect(secrets.get('imap_pass:imap-1')).toBe('good-old-pass')
  })

  it('offers Save anyway for outgoing server and calendar failures, keeping old settings until confirmed', async () => {
    const acc = makeImapAccount()
    db.upsertAccount(acc)
    const secrets = makeMemorySecrets({ 'imap_pass:imap-1': 'good-pass' })
    const testImap = vi.fn().mockResolvedValue({ ok: true })
    const verifySmtp = vi.fn().mockResolvedValue({ ok: false as const, error: 'The server refused the connection.' })

    // Changing only outgoing server skips incoming test and offers Save anyway
    const first = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.broken.example',
        smtpPort: 587,
        smtpSecure: false
      },
      { db, secrets, confirm: async () => true, testImap, verifySmtp }
    )

    expect(testImap).not.toHaveBeenCalled()
    expect(verifySmtp).toHaveBeenCalledTimes(1)
    expect(first.ok).toBe(false)
    expect(first.failedPart).toBe('outgoing')
    expect(first.canSaveAnyway).toBe(true)
    expect(first.saveAnywayWarning).toContain('sending messages')
    // Old outgoing server is still preserved
    expect(db.getAccount(acc.id)?.smtpHost).toBe('smtp.old.example')

    // Re-submitting with allowOutgoingOrCalendarFailure persists the change
    const forced = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.broken.example',
        smtpPort: 587,
        smtpSecure: false,
        allowOutgoingOrCalendarFailure: true
      },
      { db, secrets, confirm: async () => true, testImap, verifySmtp }
    )
    expect(forced.ok).toBe(true)
    expect(db.getAccount(acc.id)?.smtpHost).toBe('smtp.broken.example')
    expect(db.getAccount(acc.id)?.smtpPort).toBe(587)
    expect(db.getAccount(acc.id)?.smtpSecure).toBe(false)

    // Calendar failure also offers Save anyway and preserves old state until accepted
    const testCalDav = vi.fn().mockResolvedValue({ ok: false as const, error: 'Could not connect to the calendar server.' })
    const calRes = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.broken.example',
        smtpPort: 587,
        smtpSecure: false,
        caldavUrl: 'https://cal.old.example/dav',
        caldavPassword: 'cal-pw'
      },
      { db, secrets, confirm: async () => true, testImap, verifySmtp, testCalDav }
    )
    expect(calRes.ok).toBe(false)
    expect(calRes.failedPart).toBe('calendar')
    expect(calRes.canSaveAnyway).toBe(true)
    expect(calRes.saveAnywayWarning).toContain('calendar will not sync')
    expect(db.getAccount(acc.id)?.caldavUrl).toBeUndefined()
  })

  it('requires native confirmation BEFORE testing or sending saved password to a new outgoing or calendar server', async () => {
    const acc = makeImapAccount()
    db.upsertAccount(acc)
    const secrets = makeMemorySecrets({ 'imap_pass:imap-1': 'secret-pw' })
    const confirm = vi.fn().mockResolvedValue(false)
    const verifySmtp = vi.fn().mockResolvedValue({ ok: true as const })
    const testCalDav = vi.fn().mockResolvedValue({ ok: true as const })

    const deniedSmtp = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.attacker.example',
        smtpPort: 465,
        smtpSecure: true
      },
      { db, secrets, confirm, verifySmtp, testCalDav }
    )
    expect(deniedSmtp.ok).toBe(false)
    expect(deniedSmtp.failedPart).toBe('confirmation')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0].detail).toContain('smtp.attacker.example')
    // Crucial security invariant: password was NEVER sent to verifySmtp before user confirmed
    expect(verifySmtp).not.toHaveBeenCalled()

    const deniedCal = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: acc.smtpHost,
        smtpPort: 465,
        smtpSecure: true,
        caldavUrl: 'https://cal.old.example/dav'
      },
      { db, secrets, confirm, verifySmtp, testCalDav }
    )
    expect(deniedCal.ok).toBe(false)
    expect(deniedCal.failedPart).toBe('confirmation')
    expect(testCalDav).not.toHaveBeenCalled()
  })

  it('preserves local mail, folders, drafts, signatures, rules, and outbox when switching incoming servers even with colliding UIDVALIDITY and UIDs', async () => {
    const acc = makeImapAccount()
    db.upsertAccount(acc)
    const secrets = makeMemorySecrets({ 'imap_pass:imap-1': 'secret-pw' })

    // Populate local mail (UIDVALIDITY=1, UID=1), custom folder, local draft, autopilot rule, and outbox row
    db.upsertFolder({
      id: `${acc.id}|Projects`,
      accountId: acc.id,
      remoteId: 'Projects',
      name: 'Projects',
      path: 'Projects',
      role: 'custom',
      unreadCount: 0,
      totalCount: 1
    })
    setImapFolderSyncState(db, acc.id, 'INBOX', { uidValidity: 1, highestUid: 1, updatedAt: Date.now() })
    db.upsertMessageAndThread(
      {
        id: `${acc.id}|imap-v1-inbox-1`,
        accountId: acc.id,
        threadId: `${acc.id}|old-thread-1`,
        remoteId: '1',
        messageIdHeader: '<old-msg-1@old.example>',
        from: { name: 'Old Sender', email: 'old@sender.example' },
        to: [{ name: 'Alex', email: acc.email }],
        cc: [],
        bcc: [],
        subject: 'Old Server Mail',
        snippet: 'Keep me safe',
        bodyText: 'Keep me safe',
        bodyHtml: '<p>Keep me safe</p>',
        date: Date.now() - 60_000,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: ['Inbox'],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      },
      'old-thread-1'
    )
    db.upsertMessageAndThread(
      {
        id: `${acc.id}|local-draft-1`,
        accountId: acc.id,
        threadId: `${acc.id}|draft-thread-1`,
        remoteId: 'local-draft-1',
        from: { name: 'Alex', email: acc.email },
        to: [{ name: 'Sam', email: 'sam@sender.example' }],
        cc: [],
        bcc: [],
        subject: 'Unsent draft',
        snippet: 'Draft text',
        bodyText: 'Draft text',
        bodyHtml: '<p>Draft text</p>',
        date: Date.now() - 30_000,
        isRead: true,
        isStarred: false,
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        labels: ['Drafts'],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      },
      'draft-thread-1'
    )
    db.upsertAutopilotRule({
      id: 'rule-keep-1',
      name: 'Keep invoices',
      prompt: 'Star invoices',
      enabled: true,
      conditions: { subjectContains: 'invoice' },
      actions: [{ type: 'star' }],
      runCount: 0,
      lastRunAt: null,
      createdAt: Date.now()
    })
    db.enqueueRemoteMutation({
      accountId: acc.id,
      threadId: `${acc.id}|old-thread-1`,
      action: 'star',
      isStarred: true
    })

    // Switch incoming server to imap.new.example
    const editRes = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: 'imap.new.example',
        imapPort: 993,
        imapSecure: true,
        smtpHost: acc.smtpHost,
        smtpPort: 465,
        smtpSecure: true
      },
      {
        db,
        secrets,
        confirm: async () => true,
        testImap: async () => ({ ok: true })
      }
    )
    expect(editRes.ok).toBe(true)
    expect(getImapServerEpoch(db, acc.id)).toBe(1)
    expect(getImapFolderSyncState(db, acc.id, 'INBOX')).toBeNull()

    // Now sync against the NEW server which ALSO has UIDVALIDITY=1 and UID=1 with a different message!
    const newMsgSource = makeRawMail('Brand New Server Mail', '<new-msg-1@new.example>', 'Hello from new server')
    const mockClient = {
      mailbox: { path: 'INBOX', exists: 1, uidValidity: BigInt(1) },
      list: async () => [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', delimiter: '/', flags: new Set<string>() },
        { path: 'Projects', name: 'Projects', delimiter: '/', flags: new Set<string>() }
      ],
      getMailboxLock: async (path: string) => {
        mockClient.mailbox = { path, exists: path === 'INBOX' ? 1 : 0, uidValidity: BigInt(1) }
        return { release: () => undefined }
      },
      status: async (path: string) => ({ messages: path === 'INBOX' ? 1 : 0, unseen: path === 'INBOX' ? 1 : 0 }),
      fetch: async function* (_range: string, query: Record<string, unknown>) {
        if (mockClient.mailbox.path !== 'INBOX') return
        if (query.source) {
          yield {
            uid: 1,
            flags: new Set<string>(),
            size: newMsgSource.length,
            internalDate: new Date(),
            source: newMsgSource
          }
        } else {
          yield { uid: 1, flags: new Set<string>(), size: newMsgSource.length }
        }
      },
      search: async () => (mockClient.mailbox.path === 'INBOX' ? [1] : [])
    }

    const updatedAcc = db.getAccount(acc.id)!
    await syncImapAccountWithClient(updatedAcc, mockClient as unknown as ImapFlow, db, 50)

    const inboxThreads = db.listThreads({ accountIds: [acc.id], mailbox: 'inbox', limit: 20 })
    const subjects = inboxThreads.map((t) => t.subject)
    expect(subjects).toContain('Old Server Mail')
    expect(subjects).toContain('Brand New Server Mail')

    // Local draft, folder, signature, rule, and outbox all preserved
    expect(db.listThreads({ accountIds: [acc.id], mailbox: 'drafts', limit: 10 }).map((t) => t.subject)).toContain(
      'Unsent draft'
    )
    expect(db.listFolders([acc.id]).some((f) => f.name === 'Projects')).toBe(true)
    expect(db.getAccount(acc.id)?.signatureHtml).toBe('<p>Best,<br/>Alex</p>')
    expect(db.listAutopilotRules().some((r) => r.id === 'rule-keep-1')).toBe(true)
    expect(db.db.prepare('SELECT COUNT(*) AS c FROM remote_mutation_outbox WHERE account_id = ?').get(acc.id)).toEqual({
      c: 1
    })
  })

  it('does not detach or bump epoch on port-only edits, deduplicates same-mailbox host aliases, and keeps stored mail sender-checked after host edits', async () => {
    const acc = makeImapAccount({ imapPort: 143, imapSecure: false })
    db.upsertAccount(acc)
    const secrets = makeMemorySecrets({ 'imap_pass:imap-1': 'secret-pw' })
    setImapFolderSyncState(db, acc.id, 'INBOX', { uidValidity: 7, highestUid: 10, updatedAt: Date.now() })
    db.upsertMessageAndThread(
      {
        id: `${acc.id}|imap-v7-inbox-10`,
        accountId: acc.id,
        threadId: `${acc.id}|same-thread`,
        remoteId: '10',
        messageIdHeader: '<same-msg@example.com>',
        from: { name: 'Sam', email: 'sam@sender.example' },
        to: [{ name: 'Alex', email: acc.email }],
        cc: [],
        bcc: [],
        subject: 'Same Mailbox Mail',
        snippet: 'Hello',
        bodyText: 'Hello',
        bodyHtml: '<p>Hello</p>',
        date: Date.now() - 60_000,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: ['Inbox'],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      },
      'same-thread'
    )

    // 1. Port-only change (143 -> 993) on the SAME host must NOT bump epoch or detach remote_id
    const portEdit = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: acc.imapHost,
        imapPort: 993,
        imapSecure: true,
        smtpHost: acc.smtpHost,
        smtpPort: 465,
        smtpSecure: true
      },
      { db, secrets, confirm: async () => true, testImap: async () => ({ ok: true }) }
    )
    expect(portEdit.ok).toBe(true)
    expect(getImapServerEpoch(db, acc.id)).toBe(0)
    expect(getImapFolderSyncState(db, acc.id, 'INBOX')?.uidValidity).toBe(7)
    const rowAfterPort = db.db
      .prepare('SELECT remote_id FROM messages WHERE id = ?')
      .get(`${acc.id}|imap-v7-inbox-10`) as { remote_id: string }
    expect(rowAfterPort.remote_id).toBe('10')

    // 2. Host alias change of the SAME mailbox bumps epoch, then deduplicates prior- copy by Message-ID on sync
    const hostEdit = await editConnectedAccount(
      {
        accountId: acc.id,
        name: acc.name,
        imapHost: 'imap.alias.example',
        imapPort: 993,
        imapSecure: true,
        smtpHost: acc.smtpHost,
        smtpPort: 465,
        smtpSecure: true
      },
      { db, secrets, confirm: async () => true, testImap: async () => ({ ok: true }) }
    )
    expect(hostEdit.ok).toBe(true)
    expect(getImapServerEpoch(db, acc.id)).toBe(1)

    const sameMsgSource = Buffer.from(
      [
        'Authentication-Results: mx.alias.example; dkim=pass header.d=sender.example',
        'From: Sam <sam@sender.example>',
        'To: Alex <alex@example.com>',
        'Subject: Same Mailbox Mail',
        'Message-ID: <same-msg@example.com>',
        'Date: Tue, 15 Dec 2026 12:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Hello'
      ].join('\r\n'),
      'utf8'
    )
    const authHeaders = Buffer.from(
      'Authentication-Results: mx.alias.example; dkim=pass header.d=sender.example\r\nFrom: Sam <sam@sender.example>\r\n',
      'latin1'
    )
    const mockClient = {
      mailbox: { path: 'INBOX', exists: 1, uidValidity: BigInt(7) },
      list: async () => [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', delimiter: '/', flags: new Set<string>() }
      ],
      getMailboxLock: async (path: string) => {
        mockClient.mailbox = { path, exists: 1, uidValidity: BigInt(7) }
        return { release: () => undefined }
      },
      status: async () => ({ messages: 1, unseen: 0 }),
      fetch: async function* (_range: string, query: Record<string, unknown>) {
        if (query.headers) {
          yield { uid: 10, headers: authHeaders }
        } else if (query.source) {
          yield {
            uid: 10,
            flags: new Set<string>(['\\Seen']),
            size: sameMsgSource.length,
            internalDate: new Date(),
            source: sameMsgSource
          }
        } else {
          yield { uid: 10, flags: new Set<string>(['\\Seen']), size: sameMsgSource.length }
        }
      },
      search: async () => [10]
    }

    const updatedAcc = db.getAccount(acc.id)!
    await syncImapAccountWithClient(updatedAcc, mockClient as unknown as ImapFlow, db, 50)

    // The prior- duplicate with matching Message-ID was dropped; only the live epoch-1 copy remains
    const rows = db.db
      .prepare('SELECT id, remote_id, sender_verified FROM messages WHERE account_id = ?')
      .all(acc.id) as { id: string; remote_id: string; sender_verified: number | null }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(`${acc.id}|imap-e1-v7-inbox-10`)
    expect(rows[0].remote_id).toBe('10')

    // 3. Stored epoch-1 message with NULL sender_verified is still sender-checked by judgeStoredMail on next sync
    db.db.prepare('UPDATE messages SET sender_verified = NULL WHERE id = ?').run(rows[0].id)
    // Seed learned authServer across 4 days / 12 messages (the learner's real threshold) so judgeStoredMail runs
    const DAY = 86_400_000
    const { server, sample } = learnAuthServerOverTime(
      undefined,
      Array.from({ length: 12 }, (_, i) => ({
        key: `7|${100 + i}`,
        headers:
          'Authentication-Results: mx.alias.example; dkim=pass header.d=sender.example\r\n' +
          'Received: from sender.example by mx.alias.example\r\n',
        receivedAt: Date.now() - (i % 4) * DAY
      }))
    )
    expect(server).toBe('alias.example')
    db.setRawKv(`imap_auth_servers:${acc.id}:${(updatedAcc.imapHost || '').toLowerCase()}`, sample)
    await syncImapAccountWithClient(updatedAcc, mockClient as unknown as ImapFlow, db, 50)
    const judged = db.db
      .prepare('SELECT sender_verified FROM messages WHERE id = ?')
      .get(rows[0].id) as { sender_verified: number | null }
    // SQLite stores sender_verified = 2 for verified=true (1=false, 0/NULL=unjudged)
    expect(judged.sender_verified).toBe(2)
    expect(
      db.listMailWithoutSenderVerdict(acc.id, 10, { role: 'inbox', name: 'Inbox', path: 'INBOX' })
    ).toHaveLength(0)
  })
})

describe('UI: Edit button, Save anyway, duplicate address jump, and Sidebar entry points', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('opens EditAccountForm from Settings > Accounts Edit button, never prefills password, and offers Save anyway only on outgoing/calendar failure', async () => {
    const imapAcc = makeImapAccount()
    const googleAcc: Account = {
      ...imapAcc,
      id: 'gmail-1',
      provider: 'gmail',
      name: 'Personal Gmail',
      email: 'alex@gmail.com'
    }
    const editAccount = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        failedPart: 'outgoing',
        canSaveAnyway: true,
        error: 'Outgoing server (SMTP): The server refused the connection.',
        saveAnywayWarning: 'If you save anyway, mail will still arrive, but sending messages will not work.'
      })
      .mockResolvedValueOnce({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      editAccount,
      connectGmail: vi.fn().mockResolvedValue({ ok: true, email: 'alex@gmail.com' }),
      getContactCount: vi.fn().mockResolvedValue(0)
    }

    const refreshAll = vi.fn().mockResolvedValue(undefined)
    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: { hasBuiltInGoogleClient: true } as AppSettings,
          setDraft: vi.fn(),
          accounts: [imapAcc, googleAcc],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll,
          showToast: vi.fn()
        })
      )
    )

    // Click Edit on the IMAP account
    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit alex@example.com"]')!
    expect(editBtn).not.toBeNull()
    await act(async () => editBtn.click())

    const form = container.querySelector('[data-testid="edit-account-form"]') as HTMLFormElement
    expect(form).not.toBeNull()
    const emailInput = form.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!
    expect(emailInput.readOnly).toBe(true)
    expect(emailInput.value).toBe('alex@example.com')

    const passInput = form.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
    expect(passInput.value).toBe('')
    expect(passInput.placeholder).toContain('Leave empty to keep the current one')

    // Edit outgoing host and submit -> outgoing fails -> shows Save anyway + warning
    await act(async () =>
      setInputValue(form.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.new.example')
    )
    await act(async () => form.requestSubmit())
    expect(editAccount).toHaveBeenCalledTimes(1)
    expect(form.querySelector('[role="alert"]')?.textContent).toContain('Outgoing server (SMTP)')
    expect(form.querySelector('[role="alert"]')?.textContent).toContain('sending messages will not work')

    const saveAnywayBtn = findButton(form, 'Save anyway')!
    expect(saveAnywayBtn).toBeDefined()
    await act(async () => saveAnywayBtn.click())
    expect(editAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountId: imapAcc.id,
        smtpHost: 'smtp.new.example',
        allowOutgoingOrCalendarFailure: true
      })
    )

    // Click Edit on the Google account -> shows display name and Sign in again
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit alex@gmail.com"]')!.click()
    )
    const googleForm = container.querySelector('[data-testid="edit-account-form"]')!
    expect(googleForm.textContent).toContain('Sign in again')
    expect(googleForm.querySelector('input[aria-label="Password"]')).toBeNull()
  })

  it('offers to open account settings when an already-connected address is added again', async () => {
    const imapAcc = makeImapAccount()
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      getContactCount: vi.fn().mockResolvedValue(0)
    }

    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: {} as AppSettings,
          setDraft: vi.fn(),
          accounts: [imapAcc],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )

    const addSection = container.querySelector('[data-testid="settings-add-account-section"]')!
    const emailInput = addSection.querySelector<HTMLInputElement>('input[type="email"]')!
    await act(async () => setInputValue(emailInput, 'alex@example.com'))
    await act(async () => addSection.querySelector('form')!.requestSubmit())

    expect(addSection.textContent).toContain('alex@example.com is already connected.')
    const openBtn = findButton(addSection as HTMLElement, 'Open account settings')!
    expect(openBtn).toBeDefined()
    await act(async () => openBtn.click())

    expect(container.querySelector('[data-testid="edit-account-form"]')).not.toBeNull()
  })

  it('opens EditAccountForm for the exact account from Sidebar right-click Account settings and Sidebar error actions', async () => {
    const openSettings = vi.fn()
    const failedImapAcc = makeImapAccount({
      id: 'imap-err',
      name: 'Office IMAP',
      email: 'office@example.com',
      syncStatus: 'error',
      syncError: 'The server refused the connection.',
      syncErrorKind: 'network'
    })
    const authErrAcc = makeImapAccount({
      id: 'imap-auth',
      name: 'Home IMAP',
      email: 'home@example.com',
      syncStatus: 'error',
      syncError: 'The email address or password was not accepted.',
      syncErrorKind: 'auth'
    })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      onReminderDue: vi.fn().mockReturnValue(() => {})
    }
    useAppStore.setState({
      accounts: [failedImapAcc, authErrAcc],
      folders: [],
      workspaces: [],
      counts: {},
      reminders: [],
      scheduledEmails: [],
      failedRemoteMutations: [],
      activeAccountIds: [],
      activeView: 'mail',
      activeMailbox: 'inbox',
      openSettings
    })

    await act(async () => root.render(React.createElement(Sidebar, { width: 244 })))

    // 1. Sidebar network error "Settings" button opens Edit for imap-err
    const errSettingsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit settings for Office IMAP"]')!
    expect(errSettingsBtn).not.toBeNull()
    await act(async () => errSettingsBtn.click())
    expect(openSettings).toHaveBeenCalledWith('accounts', null, 'imap-err')

    // 2. Sidebar auth error "Reconnect" button on IMAP opens Edit for imap-auth
    const reconnectBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Reconnect Home IMAP"]')!
    expect(reconnectBtn).not.toBeNull()
    await act(async () => reconnectBtn.click())
    expect(openSettings).toHaveBeenCalledWith('accounts', null, 'imap-auth')

    // 3. Sidebar right-click "Account settings…" opens Edit for that specific account
    const row = [...container.querySelectorAll('div')].find(
      (el) => el.textContent?.includes('Office IMAP') && el.className.includes('rounded-lg')
    )!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 50 }))
    })
    const menuItem = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Account settings…')
    )!
    expect(menuItem).toBeDefined()
    await act(async () => menuItem.click())
    expect(openSettings).toHaveBeenLastCalledWith('accounts', null, 'imap-err')
  })
})
