import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

class FakeExpoSqliteDb {
  private readonly raw: DatabaseSync
  constructor() {
    this.raw = new DatabaseSync(':memory:')
  }
  execSync(sql: string): void {
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const stmt = this.raw.prepare(sql)
    const res = stmt.run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    const stmt = this.raw.prepare(sql)
    return (stmt.get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    const stmt = this.raw.prepare(sql)
    return stmt.all(...((params ?? []) as never[])) as T[]
  }
  withTransactionSync(fn: () => void): void {
    this.raw.exec('BEGIN;')
    try {
      fn()
      this.raw.exec('COMMIT;')
    } catch (err) {
      this.raw.exec('ROLLBACK;')
      throw err
    }
  }
  close(): void {
    this.raw.close()
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'everybox-mobile-att-'))
const cacheRoot = join(tempRoot, 'cache')
mkdirSync(cacheRoot, { recursive: true })

let fakeDb: FakeExpoSqliteDb | null = null
const vault = new Map<string, string>()

const mockGetNetworkState = vi.fn(async () => ({
  isConnected: true,
  isWifi: true,
  isMetered: false
}))
const mockDownloadImapAttachment = vi.fn(
  async (
    _cfg: unknown,
    _folder: string,
    _uid: number,
    _partId: string | null,
    _filename: string,
    destPath: string
  ) => {
    const fsPath = destPath.startsWith('file://') ? destPath.slice(7) : destPath
    mkdirSync(dirname(fsPath), { recursive: true })
    const payload = Buffer.from('IMAP-STREAMED-BYTES')
    writeFileSync(fsPath, payload)
    return { ok: true, localPath: destPath, sizeBytes: payload.length }
  }
)

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xcd)
}))
vi.mock('expo-sqlite', () => ({
  get defaultDatabaseDirectory() {
    return tempRoot.replace(/\\/g, '/')
  },
  openDatabaseSync: () => {
    fakeDb = new FakeExpoSqliteDb()
    return fakeDb
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('expo-file-system', () => ({
  Directory: class {},
  File: class {},
  Paths: { cache: { uri: `file://${cacheRoot.replace(/\\/g, '/')}` } }
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => void vault.delete(k),
  httpsGetWithoutRedirects: vi.fn(),
  getNetworkState: () => mockGetNetworkState(),
  downloadImapAttachment: (...args: unknown[]) =>
    mockDownloadImapAttachment(...(args as Parameters<typeof mockDownloadImapAttachment>)),
  sendImapMessage: vi.fn(async () => ({ ok: true }))
}))
vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'test-oauth-token')
}))

const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const attachmentStore = await import('../apps/mobile/src/attachments/attachmentStore')
const attachmentSecurity = await import('../apps/mobile/src/attachments/attachmentSecurity')
const composeAttachments = await import('../apps/mobile/src/attachments/composeAttachments')
const { buildMultipartMessage } = await import('../apps/mobile/src/sync/mimeMessage')
const { syncMicrosoftAccount, sendMicrosoftMessage } = await import(
  '../apps/mobile/src/sync/graphDelta'
)
const { syncGmailAccount } = await import('../apps/mobile/src/sync/gmailRest')

function stripFileScheme(uri: string): string {
  return uri.startsWith('file://') ? uri.slice(7) : uri
}

function createNodeFsAdapter(rootDir: string): attachmentStore.AttachmentFsAdapter {
  const rootUri = `file://${rootDir.replace(/\\/g, '/')}`
  return {
    getCacheRootUri: () => rootUri,
    ensureDir: async (uri: string) => {
      mkdirSync(stripFileScheme(uri), { recursive: true })
    },
    exists: async (uri: string) => existsSync(stripFileScheme(uri)),
    getFileSize: async (uri: string) => {
      const p = stripFileScheme(uri)
      return existsSync(p) ? statSync(p).size : 0
    },
    writeBytes: async (uri: string, bytes: Uint8Array) => {
      const p = stripFileScheme(uri)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, Buffer.from(bytes))
      return bytes.length
    },
    readBase64: async (uri: string) => readFileSync(stripFileScheme(uri)).toString('base64'),
    readUtf8: async (uri: string) => readFileSync(stripFileScheme(uri), 'utf8'),
    deleteFile: async (uri: string) => {
      const p = stripFileScheme(uri)
      if (existsSync(p)) rmSync(p, { force: true })
    }
  }
}

describe('Mobile Offline Attachment Store, Security, Transports & Compose', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    mockGetNetworkState.mockReset()
    mockGetNetworkState.mockResolvedValue({ isConnected: true, isWifi: true, isMetered: false })
    mockDownloadImapAttachment.mockClear()

    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.execSync(
      'DELETE FROM attachments; DELETE FROM drafts; DELETE FROM calendar_events; DELETE FROM mutation_guards; DELETE FROM offline_queue; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;'
    )
    attachmentStore.setAttachmentFsAdapterForTests(createNodeFsAdapter(cacheRoot))

    mobileDb.upsertAccount({
      id: 'acc-gmail',
      provider: 'gmail',
      name: 'Work Gmail',
      email: 'alex@example.com',
      color: '#3B82F6',
      icon: 'briefcase',
      isEnabled: true
    })
    mobileDb.upsertAccount({
      id: 'acc-imap',
      provider: 'imap',
      name: 'Fastmail',
      email: 'alex@fastmail.example',
      color: '#10B981',
      icon: 'mail',
      imapHost: 'imap.fastmail.example',
      imapPort: 993,
      imapSecure: true,
      smtpHost: 'smtp.fastmail.example',
      smtpPort: 465,
      smtpSecure: true,
      username: 'alex@fastmail.example',
      isEnabled: true
    })
    mobileDb.setAttachmentCacheCapBytes(mobileDb.DEFAULT_ATTACHMENT_CACHE_CAP_BYTES)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    fakeDb?.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('persists attachment metadata in SQLite v7 and preserves cache state across re-syncs', async () => {
    const now = Date.now()
    const threadRow = {
      id: 'acc-gmail|gm-thread-1',
      accountId: 'acc-gmail',
      subject: 'Q3 Roadmap',
      snippet: 'Attached is the roadmap PDF',
      latestFromName: 'Maya Lin',
      latestFromEmail: 'maya@example.com',
      lastMessageAt: now,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: true,
      category: 'primary' as const,
      folderRole: 'inbox' as const,
      trackersBlocked: 0
    }
    const msgRow = {
      id: 'acc-gmail|gm-msg-1',
      threadId: 'acc-gmail|gm-thread-1',
      accountId: 'acc-gmail',
      remoteUid: 0,
      remoteId: 'gm-msg-1',
      remoteFolder: 'INBOX',
      messageIdHeader: '<gm-1@example.com>',
      folderRole: 'inbox' as const,
      fromName: 'Maya Lin',
      fromEmail: 'maya@example.com',
      toLabel: 'to alex@example.com',
      subject: 'Q3 Roadmap',
      snippet: 'Attached is the roadmap PDF',
      bodyText: 'Please review.',
      bodyHtml: '',
      sentAt: now,
      isRead: false,
      isStarred: false,
      isReplied: false,
      isSelf: false,
      attachmentsJson: JSON.stringify([
        {
          id: 'acc-gmail|gm-msg-1|att-loc-1',
          providerLocator: 'ANGjdJ8testLocator',
          filename: 'Q3_Roadmap.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 120_000,
          sizeLabel: '117 KB'
        }
      ])
    }

    mobileDb.upsertSyncedThreadsAndMessages([threadRow], [msgRow])

    const list = mobileDb.listMessageAttachments('acc-gmail|gm-msg-1')
    expect(list).toHaveLength(1)
    expect(list[0].providerLocator).toBe('ANGjdJ8testLocator')
    expect(list[0].cacheState).toBe('remote')
    expect(list[0].sizeBytes).toBe(120_000)

    // Simulate caching locally
    const cachedFile = join(cacheRoot, 'cached-roadmap.pdf')
    writeFileSync(cachedFile, Buffer.from('%PDF-1.4 test'))
    mobileDb.updateAttachmentCacheState(list[0].id, {
      localPath: `file://${cachedFile.replace(/\\/g, '/')}`,
      cacheState: 'cached',
      cachedAt: now,
      lastAccessedAt: now,
      cacheBytes: 13
    })

    // Re-sync the same message; local cache state must be preserved
    mobileDb.upsertSyncedThreadsAndMessages(
      [{ ...threadRow, isRead: true }],
      [{ ...msgRow, isRead: true }]
    )

    const afterResync = mobileDb.getAttachmentById(list[0].id)
    expect(afterResync?.cacheState).toBe('cached')
    expect(afterResync?.localPath).toContain('cached-roadmap.pdf')

    const msgs = mobileDb.loadThreadMessages('acc-gmail|gm-thread-1')
    expect(msgs[0].attachments?.[0].cacheState).toBe('cached')
    expect(msgs[0].attachments?.[0].sizeBytes).toBe(120_000)
  })

  it('auto-prefetches <= 2 MB on unmetered Wi-Fi, skips metered/cellular & > 2 MB, and opens offline', async () => {
    const now = Date.now()
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        {
          id: 'acc-gmail|gm-thread-pre',
          accountId: 'acc-gmail',
          subject: 'Files',
          snippet: 'Small and large files',
          latestFromName: 'Maya Lin',
          latestFromEmail: 'maya@example.com',
          lastMessageAt: now,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: true,
          category: 'primary',
          folderRole: 'inbox',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'acc-gmail|gm-msg-pre',
          threadId: 'acc-gmail|gm-thread-pre',
          accountId: 'acc-gmail',
          remoteUid: 0,
          remoteId: 'gm-msg-pre',
          remoteFolder: 'INBOX',
          messageIdHeader: '<gm-pre@example.com>',
          folderRole: 'inbox',
          fromName: 'Maya Lin',
          fromEmail: 'maya@example.com',
          toLabel: 'to alex@example.com',
          subject: 'Files',
          snippet: 'Small and large files',
          bodyText: 'See attached.',
          bodyHtml: '',
          sentAt: now,
          isRead: false,
          isStarred: false,
          isReplied: false,
          isSelf: false,
          attachmentsJson: JSON.stringify([
            {
              id: 'att-small',
              providerLocator: 'loc-small',
              filename: 'notes.txt',
              mimeType: 'text/plain',
              sizeBytes: 1024,
              sizeLabel: '1 KB'
            },
            {
              id: 'att-large',
              providerLocator: 'loc-large',
              filename: 'archive.zip',
              mimeType: 'application/zip',
              sizeBytes: 4 * 1024 * 1024,
              sizeLabel: '4.0 MB'
            }
          ])
        }
      ]
    )

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        data: Buffer.from('Hello offline world').toString('base64url')
      })
    }))
    vi.stubGlobal('fetch', fetchMock)

    const gmailAccount = mobileDb.listAccounts().find((a) => a.id === 'acc-gmail')!

    // Metered Wi-Fi -> skip prefetch
    mockGetNetworkState.mockResolvedValueOnce({ isConnected: true, isWifi: true, isMetered: true })
    const meteredRes = await attachmentStore.prefetchSmallAttachmentsForAccount(gmailAccount)
    expect(meteredRes.prefetched).toBe(0)
    expect(meteredRes.skippedReason).toBe('metered-or-cellular')
    expect(fetchMock).not.toHaveBeenCalled()

    // Unmetered Wi-Fi -> prefetch only <= 2 MB
    mockGetNetworkState.mockResolvedValueOnce({ isConnected: true, isWifi: true, isMetered: false })
    const wifiRes = await attachmentStore.prefetchSmallAttachmentsForAccount(gmailAccount)
    expect(wifiRes.prefetched).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [smallAtt, largeAtt] = mobileDb.listMessageAttachments('acc-gmail|gm-msg-pre')
    expect(mobileDb.getAttachmentById(smallAtt.id)?.cacheState).toBe('cached')
    expect(mobileDb.getAttachmentById(largeAtt.id)?.cacheState).toBe('remote')

    // Offline read: ensureAttachmentCached must serve from cache with zero network calls
    fetchMock.mockClear()
    const offlineRead = await attachmentStore.ensureAttachmentCached(smallAtt.id)
    expect(offlineRead.fromCache).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    const content = await attachmentStore.readLocalAttachmentUtf8(offlineRead.localPath)
    expect(content).toBe('Hello offline world')
  })

  it('evicts least-recently-used attachments when cache cap is exceeded and clears cache without losing messages, drafts, or queue', async () => {
    const now = Date.now()
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        {
          id: 'acc-imap|imap-thread-1',
          accountId: 'acc-imap',
          subject: 'LRU test',
          snippet: 'Two files',
          latestFromName: 'Sam',
          latestFromEmail: 'sam@example.com',
          lastMessageAt: now,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: true,
          category: 'primary',
          folderRole: 'inbox',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'acc-imap|101',
          threadId: 'acc-imap|imap-thread-1',
          accountId: 'acc-imap',
          remoteId: '101',
          remoteUid: 101,
          remoteFolder: 'INBOX',
          messageIdHeader: '<imap-101@example.com>',
          folderRole: 'inbox',
          fromName: 'Sam',
          fromEmail: 'sam@example.com',
          toLabel: 'to alex@fastmail.example',
          subject: 'LRU test',
          snippet: 'Two files',
          bodyText: 'Body',
          bodyHtml: '',
          sentAt: now,
          isRead: false,
          isStarred: false,
          isReplied: false,
          isSelf: false,
          attachmentsJson: JSON.stringify([
            {
              id: 'imap-att-1',
              providerLocator: '2',
              filename: 'first.txt',
              mimeType: 'text/plain',
              sizeBytes: 19,
              sizeLabel: '19 B'
            },
            {
              id: 'imap-att-2',
              providerLocator: '3',
              filename: 'second.txt',
              mimeType: 'text/plain',
              sizeBytes: 19,
              sizeLabel: '19 B'
            }
          ])
        }
      ]
    )

    const [att1, att2] = mobileDb.listMessageAttachments('acc-imap|101')
    expect(att1).toBeTruthy()
    expect(att2).toBeTruthy()

    // Cap at 10 MB (minimum allowed cap); each streamed file reports 6 MB -> caching second evicts first
    mobileDb.setAttachmentCacheCapBytes(10 * 1024 * 1024)
    const SIX_MB = 6 * 1024 * 1024
    mockDownloadImapAttachment.mockImplementation(
      async (
        _cfg: unknown,
        _folder: string,
        _uid: number,
        _partId: string | null,
        _filename: string,
        destPath: string
      ) => {
        const fsPath = destPath.startsWith('file://') ? destPath.slice(7) : destPath
        mkdirSync(dirname(fsPath), { recursive: true })
        writeFileSync(fsPath, Buffer.from('IMAP-STREAMED-BYTES'))
        return { ok: true, localPath: destPath, sizeBytes: SIX_MB }
      }
    )

    const first = await attachmentStore.ensureAttachmentCached(att1.id)
    expect(first.fromCache).toBe(false)
    expect(existsSync(stripFileScheme(first.localPath))).toBe(true)

    // Ensure second has a strictly newer last_accessed_at
    mobileDb.touchAttachmentAccess(att1.id, now - 10_000)

    const second = await attachmentStore.ensureAttachmentCached(att2.id)
    expect(second.fromCache).toBe(false)
    expect(existsSync(stripFileScheme(second.localPath))).toBe(true)

    // First should have been evicted by LRU
    expect(mobileDb.getAttachmentById(att1.id)?.cacheState).toBe('remote')
    expect(existsSync(stripFileScheme(first.localPath))).toBe(false)
    expect(mobileDb.getAttachmentById(att2.id)?.cacheState).toBe('cached')

    // Save a draft and an offline queue item, then clear attachment cache
    mobileDb.saveDraft({
      id: 'draft-keep',
      accountId: 'acc-imap',
      toText: 'someone@example.com',
      ccText: '',
      bccText: '',
      subject: 'Keep me',
      bodyText: 'Draft body',
      attachmentsJson: JSON.stringify([{ id: 'pick-1', filename: 'a.pdf', sizeBytes: 100 }])
    })
    mobileDb.enqueueSendEmail({
      accountId: 'acc-imap',
      to: 'someone@example.com',
      subject: 'Queued send',
      body: 'Body',
      attachments: [
        {
          id: 'q-1',
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 500,
          localPath: second.localPath
        }
      ]
    })

    const cleared = await attachmentStore.clearAttachmentCache()
    expect(cleared.clearedCount).toBe(1)
    expect(cleared.freedBytes).toBe(SIX_MB)
    expect(mobileDb.getAttachmentById(att2.id)?.cacheState).toBe('remote')
    expect(existsSync(stripFileScheme(second.localPath))).toBe(false)

    // Synced messages, drafts, and offline_queue remain intact
    expect(mobileDb.loadThreadMessages('acc-imap|imap-thread-1')).toHaveLength(1)
    expect(mobileDb.getDraft('draft-keep')?.subject).toBe('Keep me')
    expect(mobileDb.listDueOfflineQueueItems('acc-imap')).toHaveLength(1)
  })

  it('enforces attachment security rules (OPENS_DIRECTLY, filename sanitization, zero-script preview HTML)', () => {
    expect(attachmentSecurity.isSafeToOpenDirectly('Q3_Roadmap.pdf', 'application/pdf')).toBe(true)
    expect(attachmentSecurity.isSafeToOpenDirectly('photo.png', 'image/png')).toBe(true)
    expect(
      attachmentSecurity.isSafeToOpenDirectly('malware.apk', 'application/vnd.android.package-archive')
    ).toBe(false)
    expect(attachmentSecurity.isSafeToOpenDirectly('installer.exe', 'application/octet-stream')).toBe(false)
    expect(attachmentSecurity.isSafeToOpenDirectly('payload.html', 'text/html')).toBe(false)
    expect(attachmentSecurity.isSafeToOpenDirectly('script.js', 'application/javascript')).toBe(false)

    expect(attachmentSecurity.sanitizeAttachmentFilename('../../etc/passwd')).toBe('passwd')
    expect(attachmentSecurity.sanitizeAttachmentFilename('bad\x00name.pdf')).toBe('badname.pdf')

    const textHtml = attachmentSecurity.buildSandboxedTextPreviewHtml('<script>alert(1)</script>', false)
    expect(textHtml).toContain("script-src 'none'")
    expect(textHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(textHtml).not.toContain('<script>alert(1)</script>')

    const pdfHtml = attachmentSecurity.buildSandboxedPdfPreviewHtml('JVBERi0xLjQ=', 'report.pdf', true)
    expect(pdfHtml).toContain("script-src 'none'")
    expect(pdfHtml).toContain('data:application/pdf;base64,JVBERi0xLjQ=')
  })

  it('computes 25 MB compose budget and builds valid RFC 2045 multipart/mixed messages', () => {
    const under = composeAttachments.computeAttachmentBudget([
      { sizeBytes: 10 * 1024 * 1024, included: true },
      { sizeBytes: 20 * 1024 * 1024, included: false }
    ])
    expect(under.isOverLimit).toBe(false)
    expect(under.includedCount).toBe(1)

    const over = composeAttachments.computeAttachmentBudget([
      { sizeBytes: 15 * 1024 * 1024, included: true },
      { sizeBytes: 11 * 1024 * 1024, included: true }
    ])
    expect(over.isOverLimit).toBe(true)
    expect(over.percentUsed).toBe(100)

    const mime = buildMultipartMessage({
      fromEmail: 'alex@example.com',
      to: ['maya@example.com'],
      subject: 'Roadmap attached',
      bodyText: 'Here is the file.',
      attachments: [
        {
          filename: 'notes.txt',
          mimeType: 'text/plain',
          contentBase64: Buffer.from('hello').toString('base64')
        }
      ]
    })
    expect(mime).toContain('Content-Type: multipart/mixed; boundary=')
    expect(mime).toContain('Content-Disposition: attachment; filename="notes.txt"')
    expect(mime).toContain('Content-Transfer-Encoding: base64')
    expect(mime).toContain(Buffer.from('hello').toString('base64'))
  })

  it('fetches real Microsoft Graph attachment metadata (no 0-byte placeholder) and uses upload sessions for > 3 MB sends', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/mailFolders/inbox/messages/delta')) {
        return {
          ok: true,
          json: async () => ({
            value: [
              {
                id: 'ms-msg-1',
                conversationId: 'ms-conv-1',
                subject: 'Q3 Roadmap',
                bodyPreview: 'See attached PDF',
                body: { contentType: 'text', content: 'See attached PDF' },
                from: { emailAddress: { name: 'Maya Lin', address: 'maya@example.com' } },
                toRecipients: [{ emailAddress: { name: 'Alex', address: 'alex@example.com' } }],
                receivedDateTime: new Date().toISOString(),
                isRead: false,
                hasAttachments: true
              }
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta-token-1'
          })
        }
      }
      if (url.includes('/messages/ms-msg-1/attachments')) {
        return {
          ok: true,
          json: async () => ({
            value: [
              {
                id: 'ms-att-locator-1',
                name: 'Q3_Roadmap.pdf',
                contentType: 'application/pdf',
                size: 452_000,
                isInline: false
              }
            ]
          })
        }
      }
      // Inline send <= 3 MB
      if (url.endsWith('/me/sendMail')) {
        return { ok: true, status: 202, text: async () => '' }
      }
      // Upload session send > 3 MB
      if (url.endsWith('/me/messages') && init?.method === 'POST') {
        return { ok: true, json: async () => ({ id: 'draft-ms-99' }) }
      }
      if (url.includes('/me/messages/draft-ms-99/attachments/createUploadSession')) {
        return {
          ok: true,
          json: async () => ({ uploadUrl: 'https://upload.microsoft.example/session/1' })
        }
      }
      if (url === 'https://upload.microsoft.example/session/1' && init?.method === 'PUT') {
        return { ok: true, status: 201, text: async () => '' }
      }
      if (url.endsWith('/me/messages/draft-ms-99/send') && init?.method === 'POST') {
        return { ok: true, status: 202, text: async () => '' }
      }
      return { ok: true, json: async () => ({ value: [] }) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const synced = await syncMicrosoftAccount({
      accountId: 'acc-ms',
      accountEmail: 'alex@example.com'
    })
    expect(synced.messages).toHaveLength(1)
    const att = synced.messages[0].attachments?.[0]
    expect(att?.filename).toBe('Q3_Roadmap.pdf')
    expect(att?.mimeType).toBe('application/pdf')
    expect(att?.size).toBe(452_000)
    expect(att?.remoteAttachmentId).toBe('ms-att-locator-1')

    // Small attachment (<= 3 MB) -> direct /me/sendMail with inline fileAttachment
    await sendMicrosoftMessage('acc-ms', {
      to: ['maya@example.com'],
      subject: 'Small file',
      bodyText: 'Attached',
      attachments: [
        {
          filename: 'small.txt',
          mimeType: 'text/plain',
          sizeBytes: 5,
          contentBase64: Buffer.from('hello').toString('base64')
        }
      ]
    })
    const sendMailCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/me/sendMail'))
    expect(sendMailCall).toBeTruthy()
    const sendMailBody = JSON.parse(String(sendMailCall![1]?.body))
    expect(sendMailBody.message.attachments[0].name).toBe('small.txt')

    // Large attachment (> 3 MB) -> draft + createUploadSession + chunked PUT + /send
    const largeBytes = Buffer.alloc(3_500_000, 0x41)
    await sendMicrosoftMessage('acc-ms', {
      to: ['maya@example.com'],
      subject: 'Large file',
      bodyText: 'Attached',
      attachments: [
        {
          filename: 'deck.pdf',
          mimeType: 'application/pdf',
          sizeBytes: largeBytes.length,
          contentBase64: largeBytes.toString('base64')
        }
      ]
    })
    const uploadSessionCall = fetchMock.mock.calls.find(([u]) =>
      String(u).includes('/createUploadSession')
    )
    const putCalls = fetchMock.mock.calls.filter(
      ([u, init]) =>
        String(u) === 'https://upload.microsoft.example/session/1' && init?.method === 'PUT'
    )
    const draftSendCall = fetchMock.mock.calls.find(([u]) =>
      String(u).endsWith('/me/messages/draft-ms-99/send')
    )
    expect(uploadSessionCall).toBeTruthy()
    expect(putCalls.length).toBeGreaterThanOrEqual(2)
    expect(draftSendCall).toBeTruthy()
  })

  it('extracts Gmail attachment partId and attachmentId locators during sync', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/profile')) {
        return { ok: true, json: async () => ({ historyId: '999' }) }
      }
      if (url.includes('/messages?')) {
        return {
          ok: true,
          json: async () => ({ messages: [{ id: 'gm-1', threadId: 'gt-1' }] })
        }
      }
      if (url.includes('/messages/gm-1')) {
        return {
          ok: true,
          json: async () => ({
            id: 'gm-1',
            threadId: 'gt-1',
            labelIds: ['INBOX', 'UNREAD'],
            internalDate: String(Date.now()),
            snippet: 'Roadmap',
            payload: {
              headers: [
                { name: 'From', value: 'Maya Lin <maya@example.com>' },
                { name: 'To', value: 'alex@example.com' },
                { name: 'Subject', value: 'Roadmap' }
              ],
              parts: [
                {
                  partId: '0',
                  mimeType: 'text/plain',
                  body: { data: Buffer.from('See attached').toString('base64url') }
                },
                {
                  partId: '1',
                  filename: 'Q3_Roadmap.pdf',
                  mimeType: 'application/pdf',
                  body: { attachmentId: 'ANGjdJ8_REAL_ID', size: 222_000 }
                }
              ]
            }
          })
        }
      }
      return { ok: true, json: async () => ({}) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await syncGmailAccount({
      accountId: 'acc-gmail',
      accountEmail: 'alex@example.com'
    })
    expect(res.messages).toHaveLength(1)
    expect(res.messages[0].attachments?.[0].remoteAttachmentId).toBe('ANGjdJ8_REAL_ID')
    expect(res.messages[0].attachments?.[0].partId).toBe('1')
    expect(res.messages[0].attachments?.[0].mimeType).toBe('application/pdf')
  })
})
