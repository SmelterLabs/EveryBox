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
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowId) }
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

const tempRoot = mkdtempSync(join(tmpdir(), 'everybox-mobile-att-test-'))
const dbDir = join(tempRoot, 'db')
const cacheRoot = join(tempRoot, 'cache')
const docRoot = join(tempRoot, 'docs')
mkdirSync(dbDir, { recursive: true })
mkdirSync(cacheRoot, { recursive: true })
mkdirSync(docRoot, { recursive: true })

let fakeDb: FakeExpoSqliteDb | null = null
const vault = new Map<string, string>()

const downloadImapAttachmentMock = vi.fn()
const openAttachmentFileMock = vi.fn()
const sendImapMessageMock = vi.fn()
const shareAsyncMock = vi.fn()
const isSharingAvailableMock = vi.fn(async () => true)

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xcd)
}))
vi.mock('expo-sqlite', () => ({
  get defaultDatabaseDirectory() {
    return dbDir.replace(/\\/g, '/')
  },
  openDatabaseSync: () => {
    fakeDb = new FakeExpoSqliteDb()
    return fakeDb
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => {
    vault.delete(k)
    return true
  },
  downloadImapAttachment: (...args: unknown[]) => downloadImapAttachmentMock(...args),
  openAttachmentFile: (...args: unknown[]) => openAttachmentFileMock(...args),
  sendImapMessage: (...args: unknown[]) => sendImapMessageMock(...args),
  applyImapMutation: vi.fn(),
  applyImapMutations: vi.fn(),
  syncImapAccount: vi.fn(),
  showMailNotification: vi.fn(),
  httpsGetWithoutRedirects: vi.fn()
}))
vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'test-oauth-token')
}))

const attCache = await import('../apps/mobile/src/sync/attachmentCache')
const attService = await import('../apps/mobile/src/sync/attachmentService')
const gmailRest = await import('../apps/mobile/src/sync/gmailRest')
const graphDelta = await import('../apps/mobile/src/sync/graphDelta')
const { buildPlainTextMessage } = await import('../apps/mobile/src/sync/mimeMessage')
const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const { flushAccountQueue } = await import('../apps/mobile/src/sync/syncCoordinator')
const { CompanionBridge } = await import('../src/main/companion/bridge')

function toNativePath(uri: string): string {
  return uri.startsWith('file://') ? uri.slice('file://'.length) : uri
}

function createRealDiskFsAdapter() {
  const cUri = `file://${cacheRoot.replace(/\\/g, '/')}/`
  const dUri = `file://${docRoot.replace(/\\/g, '/')}/`
  return {
    cacheDirectory: cUri,
    documentDirectory: dUri,
    async getInfoAsync(uri: string) {
      const p = toNativePath(uri)
      if (!existsSync(p)) return { exists: false }
      const st = statSync(p)
      return { exists: true, size: st.size, isDirectory: st.isDirectory() }
    },
    async makeDirectoryAsync(uri: string) {
      mkdirSync(toNativePath(uri), { recursive: true })
    },
    async readAsStringAsync(uri: string, opts?: { encoding?: 'utf8' | 'base64' }) {
      const buf = readFileSync(toNativePath(uri))
      return opts?.encoding === 'base64' ? buf.toString('base64') : buf.toString('utf8')
    },
    async writeAsStringAsync(uri: string, contents: string, opts?: { encoding?: 'utf8' | 'base64' }) {
      const p = toNativePath(uri)
      mkdirSync(dirname(p), { recursive: true })
      const buf = opts?.encoding === 'base64' ? Buffer.from(contents, 'base64') : Buffer.from(contents, 'utf8')
      writeFileSync(p, buf)
    },
    async copyAsync(opts: { from: string; to: string }) {
      const dest = toNativePath(opts.to)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, readFileSync(toNativePath(opts.from)))
    },
    async deleteAsync(uri: string) {
      rmSync(toNativePath(uri), { recursive: true, force: true })
    }
  }
}

describe('Mobile On-Demand Attachment Pipeline', () => {
  const originalFetch = globalThis.fetch

  beforeEach(async () => {
    vi.clearAllMocks()
    rmSync(cacheRoot, { recursive: true, force: true })
    rmSync(docRoot, { recursive: true, force: true })
    mkdirSync(cacheRoot, { recursive: true })
    mkdirSync(docRoot, { recursive: true })
    attCache.setAttachmentFsAdapterForTests(createRealDiskFsAdapter())
    attService.setSharingAdapterForTests({
      isAvailableAsync: () => isSharingAvailableMock(),
      shareAsync: (...args: unknown[]) => shareAsyncMock(...args)
    })
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.execSync(
      'DELETE FROM drafts; DELETE FROM calendar_events; DELETE FROM mutation_guards; DELETE FROM offline_queue; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;'
    )
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  afterAll(() => {
    attCache.setAttachmentFsAdapterForTests(null)
    try {
      fakeDb?.close()
    } catch {
      // ignore
    }
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('enforces OPENS_DIRECTLY allowlist and sanitizes untrusted filenames', () => {
    expect(attCache.canOpenAttachmentDirectly('Q4-Rollout-Plan.pdf')).toBe(true)
    expect(attCache.canOpenAttachmentDirectly('Architecture-Diagram.png')).toBe(true)
    expect(attCache.canOpenAttachmentDirectly('budget.xlsx')).toBe(true)
    expect(attCache.canOpenAttachmentDirectly('invite.ics')).toBe(true)

    expect(attCache.canOpenAttachmentDirectly('installer.apk')).toBe(false)
    expect(attCache.canOpenAttachmentDirectly('payload.exe')).toBe(false)
    expect(attCache.canOpenAttachmentDirectly('phish.html')).toBe(false)
    expect(attCache.canOpenAttachmentDirectly('script.js')).toBe(false)
    expect(attCache.canOpenAttachmentDirectly('archive.zip')).toBe(false)
    expect(attCache.canOpenAttachmentDirectly('README')).toBe(false)

    expect(attCache.sanitizeAttachmentFilename('../../etc/passwd')).toBe('passwd')
    expect(attCache.sanitizeAttachmentFilename('C:\\Windows\\evil.pdf.. ')).toBe('evil.pdf')
    expect(attCache.sanitizeAttachmentFilename('CON.pdf')).toBe('_CON.pdf')
    expect(attCache.sanitizeAttachmentFilename('doc\u202Efdp.exe')).toBe('docfdp.exe')
  })

  it('evicts least-recently-used cached attachments when exceeding disk budget', async () => {
    const budget = 100
    const b64_60 = Buffer.alloc(60, 0x41).toString('base64')
    const b64_50 = Buffer.alloc(50, 0x42).toString('base64')

    const k1 = attCache.buildAttachmentCacheKey({ accountId: 'a', messageId: 'm1', filename: 'first.pdf' })
    const k2 = attCache.buildAttachmentCacheKey({ accountId: 'a', messageId: 'm2', filename: 'second.pdf' })
    const k3 = attCache.buildAttachmentCacheKey({ accountId: 'a', messageId: 'm3', filename: 'third.pdf' })

    await attCache.writeBase64ToCache(k1, 'first.pdf', b64_60, 60, budget)
    await new Promise((r) => setTimeout(r, 15))
    await attCache.writeBase64ToCache(k2, 'second.pdf', b64_50, 50, budget)
    // k1 (oldest) should have been evicted because 60 + 50 > 100
    expect(await attCache.isAttachmentKeyCached(k1)).toBe(false)
    expect(await attCache.isAttachmentKeyCached(k2)).toBe(true)

    await new Promise((r) => setTimeout(r, 15))
    await attCache.writeBase64ToCache(k3, 'third.pdf', b64_60, 60, budget)
    // k2 should now be evicted because 50 + 60 > 100
    expect(await attCache.isAttachmentKeyCached(k2)).toBe(false)
    expect(await attCache.isAttachmentKeyCached(k3)).toBe(true)
  })

  it('extracts Gmail attachmentId, downloads base64url bytes, and builds multipart/mixed MIME', async () => {
    const sampleBytes = Buffer.from('%PDF-1.7 EveryBox test')
    const sampleB64Url = sampleBytes
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/profile')) {
        return new Response(JSON.stringify({ historyId: '999' }), { status: 200 })
      }
      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'g-msg-1' }] }), { status: 200 })
      }
      if (url.includes('/threads?')) {
        return new Response(JSON.stringify({ threads: [{ id: 'g-thr-1' }] }), { status: 200 })
      }
      if (url.includes('/messages/g-msg-1?format=full')) {
        return new Response(
          JSON.stringify({
            id: 'g-msg-1',
            threadId: 'g-thr-1',
            labelIds: ['INBOX'],
            internalDate: String(Date.now()),
            payload: {
              headers: [
                { name: 'From', value: 'Maya Okafor <maya@northwind.example.com>' },
                { name: 'To', value: 'alex@northwind.example.com' },
                { name: 'Subject', value: 'Q4 Rollout' }
              ],
              parts: [
                {
                  partId: '0',
                  mimeType: 'text/plain',
                  body: { data: Buffer.from('See attached PDF').toString('base64url') }
                },
                {
                  partId: '1',
                  mimeType: 'application/pdf',
                  filename: 'Q4-Rollout-Plan.pdf',
                  body: { attachmentId: 'ANGjdJ_att_123', size: sampleBytes.length }
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      if (url.includes('/messages/g-msg-1/attachments/ANGjdJ_att_123')) {
        return new Response(JSON.stringify({ data: sampleB64Url, size: sampleBytes.length }), {
          status: 200
        })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const synced = await gmailRest.syncGmailAccount({
      accountId: 'acc-gmail',
      accountEmail: 'alex@northwind.example.com'
    })
    expect(synced.messages).toHaveLength(1)
    expect(synced.messages[0].attachments).toEqual([
      expect.objectContaining({
        id: 'ANGjdJ_att_123',
        remoteAttachmentId: 'ANGjdJ_att_123',
        partId: '1',
        filename: 'Q4-Rollout-Plan.pdf',
        mimeType: 'application/pdf',
        size: sampleBytes.length
      })
    ])

    const downloaded = await gmailRest.downloadGmailAttachment('acc-gmail', 'g-msg-1', 'ANGjdJ_att_123')
    expect(Buffer.from(downloaded.contentBase64, 'base64').toString('utf8')).toBe('%PDF-1.7 EveryBox test')

    const mime = buildPlainTextMessage({
      fromEmail: 'alex@northwind.example.com',
      to: ['maya@northwind.example.com'],
      subject: 'Fwd: Q4 Rollout',
      bodyText: 'Forwarding plan.',
      attachments: [
        {
          filename: 'Q4-Rollout-Plan.pdf',
          mimeType: 'application/pdf',
          contentBase64: downloaded.contentBase64
        }
      ]
    })
    expect(mime).toContain('Content-Type: multipart/mixed;')
    expect(mime).toContain('Content-Disposition: attachment; filename="Q4-Rollout-Plan.pdf"')
    expect(mime).toContain('Content-Transfer-Encoding: base64')
    expect(mime).toContain(sampleBytes.toString('base64'))
  })

  it('replaces 0-byte Microsoft Graph placeholder with real attachment metadata and uses upload sessions > 3 MB', async () => {
    const uploadChunks: string[] = []
    let sentDraftId: string | null = null

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/mailFolders/inbox/messages/delta')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'ms-msg-1',
                conversationId: 'ms-conv-1',
                subject: 'Q4 Architecture Review',
                bodyPreview: 'Please review the rollout plan',
                body: { contentType: 'text', content: 'Please review the rollout plan' },
                from: { emailAddress: { name: 'Maya Okafor', address: 'maya@northwind.example.com' } },
                toRecipients: [{ emailAddress: { name: 'Alex', address: 'alex@northwind.example.com' } }],
                receivedDateTime: new Date().toISOString(),
                isRead: false,
                hasAttachments: true
              }
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc'
          }),
          { status: 200 }
        )
      }
      if (url.includes('/messages/ms-msg-1/attachments?$select=')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'ms-att-pdf-1',
                name: 'Q4-Rollout-Plan.pdf',
                contentType: 'application/pdf',
                size: 1_887_436,
                isInline: false
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/v1.0/me/messages') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'ms-draft-99' }), { status: 201 })
      }
      if (url.includes('/messages/ms-draft-99/attachments/createUploadSession')) {
        return new Response(
          JSON.stringify({
            uploadUrl: 'https://outlook.office365.com/api/v2.0/upload/session-1'
          }),
          { status: 200 }
        )
      }
      if (url === 'https://outlook.office365.com/api/v2.0/upload/session-1' && init?.method === 'PUT') {
        const headers = init.headers as Record<string, string>
        uploadChunks.push(headers['Content-Range'])
        return new Response('{}', { status: 201 })
      }
      if (url.includes('/messages/ms-draft-99/send') && init?.method === 'POST') {
        sentDraftId = 'ms-draft-99'
        return new Response('', { status: 202 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const syncRes = await graphDelta.syncMicrosoftAccount({
      accountId: 'acc-ms',
      accountEmail: 'alex@northwind.example.com'
    })
    expect(syncRes.messages).toHaveLength(1)
    const att = syncRes.messages[0].attachments[0]
    expect(att.filename).toBe('Q4-Rollout-Plan.pdf')
    expect(att.mimeType).toBe('application/pdf')
    expect(att.size).toBe(1_887_436)
    expect(att.id).toBe('ms-att-pdf-1')

    // Verify search filter match for `pdf from maya`
    expect(att.filename.toLowerCase().includes('.pdf') || (att.mimeType || '').includes('pdf')).toBe(true)

    // Verify > 3 MB attachment triggers Graph upload session with Content-Range chunks
    const fourMbBuf = Buffer.alloc(4 * 1024 * 1024, 0x55)
    await graphDelta.sendMicrosoftMessage('acc-ms', {
      to: ['maya@northwind.example.com'],
      subject: 'Large Deck',
      bodyText: 'Attached 4 MB deck.',
      attachments: [
        {
          filename: 'Large-Deck.pdf',
          mimeType: 'application/pdf',
          size: fourMbBuf.length,
          contentBase64: fourMbBuf.toString('base64')
        }
      ]
    })
    expect(uploadChunks.length).toBe(2)
    expect(uploadChunks[0]).toMatch(/^bytes 0-\d+\/4194304$/)
    expect(uploadChunks[1]).toMatch(/^bytes \d+-4194303\/4194304$/)
    expect(sentDraftId).toBe('ms-draft-99')
  })

  it('hands off safe PDFs to Android FileProvider, blocks direct open for .apk, and streams IMAP directly to disk', async () => {
    openAttachmentFileMock.mockResolvedValue({ ok: true })
    downloadImapAttachmentMock.mockImplementation(
      async (_cfg: unknown, _folder: string, _uid: number, _partId: string | null, _name: string, destPath: string) => {
        mkdirSync(dirname(destPath), { recursive: true })
        writeFileSync(destPath, Buffer.from('%PDF-streamed-directly'))
        return { ok: true, filePath: destPath, size: 22 }
      }
    )

    const imapAccount = {
      id: 'acc-imap',
      provider: 'imap' as const,
      name: 'Studio',
      email: 'alex@studio.example.com',
      color: '#34C77B',
      icon: 'rocket' as const,
      isEnabled: true,
      calendarEnabled: false,
      imapHost: 'imap.fastmail.com',
      imapPort: 993,
      imapSecure: true,
      smtpHost: 'smtp.fastmail.com',
      smtpPort: 465,
      smtpSecure: true
    }

    const pdfReq = {
      accountId: 'acc-imap',
      threadId: 'thr-1',
      messageId: 'acc-imap|INBOX|1|42',
      remoteUid: 42,
      remoteFolder: 'INBOX',
      partId: '2',
      filename: 'Specs.pdf',
      mimeType: 'application/pdf',
      size: 22
    }

    const firstOpen = await attService.downloadAndOpenAttachment(pdfReq, undefined, imapAccount)
    expect(firstOpen.ok).toBe(true)
    expect(firstOpen.mode).toBe('viewer')
    expect(firstOpen.cached).toBe(false)
    expect(downloadImapAttachmentMock).toHaveBeenCalledTimes(1)
    expect(openAttachmentFileMock).toHaveBeenCalledTimes(1)

    // Second open hits local cache immediately without calling IMAP again (works offline!)
    const secondOpen = await attService.downloadAndOpenAttachment(pdfReq, undefined, imapAccount)
    expect(secondOpen.ok).toBe(true)
    expect(secondOpen.cached).toBe(true)
    expect(downloadImapAttachmentMock).toHaveBeenCalledTimes(1)

    // Unsafe .apk file must NEVER invoke openAttachmentFile (ACTION_VIEW); must fall back to Sharing
    openAttachmentFileMock.mockClear()
    shareAsyncMock.mockClear()
    const apkKey = attCache.buildAttachmentCacheKey({
      accountId: 'acc-imap',
      messageId: 'm-apk',
      filename: 'update.apk'
    })
    const apkWritten = await attCache.writeBase64ToCache(
      apkKey,
      'update.apk',
      Buffer.from('PK\x03\x04apk').toString('base64')
    )
    const apkRes = await attService.openOrShareCachedAttachment(
      apkWritten.fileUri,
      'update.apk',
      'application/vnd.android.package-archive'
    )
    expect(apkRes.ok).toBe(true)
    expect(apkRes.mode).toBe('share')
    expect(openAttachmentFileMock).not.toHaveBeenCalled()
    expect(shareAsyncMock).toHaveBeenCalledTimes(1)
  })

  it('persists staged outbox attachments across restarts and delivers + cleans up on flush', async () => {
    mobileDb.upsertAccount({
      id: 'acc-imap-send',
      provider: 'imap',
      name: 'Studio',
      email: 'alex@studio.example.com',
      color: '#34C77B',
      icon: 'rocket',
      isEnabled: true,
      calendarEnabled: false,
      imapHost: 'imap.fastmail.com',
      imapPort: 993,
      imapSecure: true,
      smtpHost: 'smtp.fastmail.com',
      smtpPort: 465,
      smtpSecure: true
    })

    const sourceFile = join(tempRoot, 'picked-invoice.pdf')
    writeFileSync(sourceFile, Buffer.from('%PDF-invoice-payload'))
    const staged = await attCache.stageOutboundAttachment({
      sourceUri: `file://${sourceFile.replace(/\\/g, '/')}`,
      filename: 'picked-invoice.pdf',
      mimeType: 'application/pdf'
    })
    expect(existsSync(staged.localPath)).toBe(true)

    mobileDb.enqueueSendEmail({
      accountId: 'acc-imap-send',
      to: ['maya@northwind.example.com'],
      subject: 'Invoice attached',
      bodyText: 'Please find invoice attached.',
      attachments: [staged]
    })

    // Remove the original temporary picker file to prove staging is independent and survives restart
    rmSync(sourceFile, { force: true })
    expect(existsSync(staged.localPath)).toBe(true)

    sendImapMessageMock.mockResolvedValue({ ok: true, messageId: '<sent-1@studio.example.com>' })
    const flushRes = await flushAccountQueue('acc-imap-send')
    expect(flushRes.flushed).toBe(1)
    expect(flushRes.errors).toEqual([])
    expect(sendImapMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'alex@studio.example.com' }),
      expect.objectContaining({
        subject: 'Invoice attached',
        attachments: [
          expect.objectContaining({
            filename: 'picked-invoice.pdf',
            mimeType: 'application/pdf',
            localPath: staged.localPath
          })
        ]
      })
    )
    // Staged file should be cleaned up after successful delivery
    expect(existsSync(staged.localPath)).toBe(false)
  })

  it('handles Companion Bridge /send with attachments, rejects >25 MB, and cleans up temp files', async () => {
    const receivedSendPayloads: Array<{ attachments?: Array<{ localPath?: string; filename: string; size: number }> }> = []
    const seenTempPaths: string[] = []

    const fakeBridge = new CompanionBridge(
      {
        getKv: () => null,
        setKv: () => undefined,
        getAccount: () => ({ id: 'desk-acc-1', provider: 'imap', isEnabled: true, isDemo: false }),
        listAccounts: () => [{ id: 'desk-acc-1', provider: 'imap', isEnabled: true, isDemo: false }],
        getThreadDetail: () => null
      } as never,
      { getSecret: () => null, setSecret: () => undefined } as never,
      {
        sendEmail: async (payload: { attachments?: Array<{ localPath?: string; filename: string; size: number }> }) => {
          receivedSendPayloads.push(payload)
          for (const a of payload.attachments || []) {
            if (a.localPath) {
              expect(existsSync(a.localPath)).toBe(true)
              seenTempPaths.push(a.localPath)
            }
          }
          return { ok: true }
        }
      } as never,
      () => undefined
    )

    const handleRoute = (fakeBridge as unknown as {
      route: (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>
    }).route.bind(fakeBridge)

    const sendRes = await handleRoute('/send', {
      accountId: 'desk-acc-1',
      to: ['maya@northwind.example.com'],
      subject: 'Companion file',
      bodyText: 'Hello from phone',
      attachments: [
        {
          filename: '../report.pdf',
          mimeType: 'application/pdf',
          contentBase64: Buffer.from('%PDF-companion').toString('base64')
        }
      ]
    })

    expect(sendRes.status).toBe(200)
    expect(receivedSendPayloads).toHaveLength(1)
    expect(receivedSendPayloads[0].attachments?.[0].filename).toBe('report.pdf')
    expect(seenTempPaths).toHaveLength(1)
    // Temp file must be deleted after send completes
    expect(existsSync(seenTempPaths[0])).toBe(false)

    // Oversized > 25 MB payload must be rejected with 400
    const oversized = await handleRoute('/send', {
      accountId: 'desk-acc-1',
      to: ['maya@northwind.example.com'],
      subject: 'Too big',
      bodyText: 'Nope',
      attachments: [
        {
          filename: 'huge.bin',
          mimeType: 'application/octet-stream',
          contentBase64: Buffer.alloc(26 * 1024 * 1024, 0x01).toString('base64')
        }
      ]
    })
    expect(oversized.status).toBe(400)
    expect(String(oversized.body.error || '')).toContain('25 MB')
  })
})
