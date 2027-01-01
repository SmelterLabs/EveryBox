import { pairAsPhone } from './pairing-helper'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import {
  COMPANION_FILE_CHUNK_BYTES,
  COMPANION_FILE_MAX_BYTES,
  CompanionBridge,
  applySearchFilters,
  cleanTrustedSender,
  companionUploadStorageName
} from '../src/main/companion/bridge'
import { parseNaturalLanguageSearch } from '../src/main/ai/nl-search'
import { openCompanionReply, sealCompanionRequest } from '../packages/shared/src/companion'
import type { Account, Attachment, SendEmailPayload } from '../src/shared/types'

const DAY = 86_400_000

function account(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-work',
    provider: 'imap',
    name: 'Alex Morgan',
    email: 'alex@studio.example',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  } as Account
}

type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
type Reply = { status: number; json: Record<string, unknown> }
type Device = { secret: string; deviceId?: string }

let dir: string
let uploadDir: string
let db: GlassmailDB
let server: Server
// Whether the scheduled message is being sent
let sendingNow = false
let bridge: CompanionBridge
let sent: SendEmailPayload[]
let sendResult: { ok: boolean; scheduledId?: string; error?: string }
let resolved: Array<Record<string, unknown>>
let attachmentBytes: Buffer

function storeMessage(opts: {
  id: string
  accountId?: string
  threadId?: string
  subject: string
  body?: string
  bodyHtml?: string
  from?: { name: string; email: string }
  date?: number
  isDraft?: boolean
  folderRole?: 'inbox' | 'archive' | 'trash' | 'drafts'
  folderName?: string
  attachments?: Attachment[]
}): { threadId: string; messageId: string } {
  const accountId = opts.accountId ?? 'acc-work'
  const threadId = opts.threadId ?? `${accountId}|thread-${opts.id}`
  const messageId = `${accountId}|msg-${opts.id}`
  const attachments = (opts.attachments || []).map((a) => ({ ...a, messageId }))
  db.upsertMessageAndThread(
    {
      id: messageId,
      accountId,
      threadId,
      remoteId: `remote-${opts.id}`,
      messageIdHeader: `<${opts.id}@mail.example>`,
      from: opts.from ?? { name: 'Jordan Lee', email: 'jordan@partner.example' },
      to: [{ name: 'Alex Morgan', email: 'alex@studio.example' }],
      cc: [],
      bcc: [],
      subject: opts.subject,
      snippet: opts.body ?? opts.subject,
      bodyText: opts.body ?? opts.subject,
      bodyHtml: opts.bodyHtml ?? `<p>${opts.body ?? opts.subject}</p>`,
      date: opts.date ?? Date.now() - DAY,
      isRead: true,
      isStarred: false,
      isDraft: opts.isDraft ?? opts.folderRole === 'drafts',
      isSent: false,
      folderRole: opts.folderRole ?? 'inbox',
      folderName: opts.folderName ?? (opts.folderRole === 'drafts' ? 'Drafts' : 'Inbox'),
      labels: ['INBOX'],
      category: 'people',
      hasAttachments: attachments.length > 0,
      attachments,
      trackersBlocked: 0
    },
    `remote-thread-${opts.id}`
  )
  return { threadId, messageId }
}

function pdf(id: string, size: number): Attachment {
  return { id, messageId: '', filename: 'Q3 plan.pdf', mimeType: 'application/pdf', size, isInline: false, remoteAttachmentId: 'part-2' }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-bridge-compose-'))
  uploadDir = join(dir, 'uploads')
  db = new GlassmailDB(dir)
  db.upsertAccount(account())
  db.upsertAccount(account({ id: 'acc-off', email: 'old@studio.example', isEnabled: false }))
  db.setRawKv('companion_bridge_enabled', '1')
  sent = []
  sendResult = { ok: true }
  resolved = []
  attachmentBytes = randomBytes(COMPANION_FILE_CHUNK_BYTES + 1234)
  const secretValues = new Map<string, string>()
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = {
    isSendingScheduled: () => sendingNow,
    syncThreadMutationToRemote: async () => undefined,
    sendEmail: async (payload: SendEmailPayload) => {
      // The real sender reads the files while it sends, so they must exist at this moment
      sent.push({
        ...payload,
        attachments: payload.attachments?.map((a) => ({
          ...a,
          id: a.localPath && existsSync(a.localPath) ? readFileSync(a.localPath).toString('utf8') : 'MISSING'
        }))
      })
      return sendResult
    }
  }
  bridge = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  bridge.setFileAccess({
    uploadDir,
    resolveAttachment: async (input) => {
      resolved.push(input)
      if (input.filename === 'broken.pdf') return { ok: false, error: 'Could not download attachment from IMAP server.' }
      const filePath = join(dir, 'cached-attachment.bin')
      writeFileSync(filePath, attachmentBytes)
      return { ok: true, filePath, safeName: 'Q3 plan.pdf' }
    }
  })
  server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  await new Promise<void>((resolve) => void server.close(() => resolve()))
  const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
  if (raw.isOpen !== false) raw.close()
  rmSync(dir, { recursive: true, force: true })
})

function post(body: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/api/companion' },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }))
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

async function call(device: Device, path: string, body: Record<string, unknown> = {}): Promise<Reply> {
  const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), (n) =>
    new Uint8Array(randomBytes(n))
  )
  const res = await post(envelope)
  const reply = openCompanionReply(device.secret, envelope.n, res.json)
  return reply ? { status: reply.status, json: reply.body } : res
}

async function pair(): Promise<Device> {
  const secret = new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
  const res = await pairAsPhone(bridge, call, secret, { phoneId: 'phone-1' })
  return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
}

async function upload(device: Device, uploadId: string, content: Buffer): Promise<void> {
  for (let offset = 0; offset < content.length || offset === 0; offset += COMPANION_FILE_CHUNK_BYTES) {
    const piece = content.subarray(offset, offset + COMPANION_FILE_CHUNK_BYTES)
    const res = await call(device, '/attachment/upload', { uploadId, offset, data: piece.toString('base64') })
    expect(res.status).toBe(200)
    expect(res.json.received).toBe(offset + piece.length)
    if (content.length === 0) break
  }
}

describe('Companion Bridge: reading an attachment', () => {
  it('hands a file to the phone in pieces that join back into the original', async () => {
    const ids = storeMessage({ id: 'a1', subject: 'Plan', attachments: [pdf('att-1', attachmentBytes.length)] })
    const device = await pair()
    const first = await call(device, '/attachment/fetch', { ...ids, attachmentId: 'att-1' })
    expect(first.status).toBe(200)
    expect(first.json).toMatchObject({
      filename: 'Q3 plan.pdf',
      mimeType: 'application/pdf',
      size: attachmentBytes.length,
      offset: 0,
      done: false
    })
    const a = Buffer.from(String(first.json.data), 'base64')
    expect(a.length).toBe(COMPANION_FILE_CHUNK_BYTES)
    const second = await call(device, '/attachment/fetch', { ...ids, attachmentId: 'att-1', offset: a.length })
    expect(second.json.done).toBe(true)
    expect(Buffer.concat([a, Buffer.from(String(second.json.data), 'base64')]).equals(attachmentBytes)).toBe(true)
    // The desktop is told which stored message and part to read; the phone never names a path
    expect(resolved[0]).toMatchObject({
      accountId: 'acc-work',
      filename: 'Q3 plan.pdf',
      remoteMessageId: 'remote-a1',
      remoteAttachmentId: 'part-2',
      folderRole: 'inbox'
    })
  })

  it('refuses an unknown attachment, an account that is not shared, an oversized file and a bad offset', async () => {
    const ids = storeMessage({ id: 'a2', subject: 'Plan', attachments: [pdf('att-1', 2048)] })
    const hidden = storeMessage({ id: 'a3', accountId: 'acc-off', subject: 'Old', attachments: [pdf('att-9', 2048)] })
    const big = storeMessage({ id: 'a4', subject: 'Video', attachments: [pdf('att-big', COMPANION_FILE_MAX_BYTES + 1)] })
    const device = await pair()
    expect((await call(device, '/attachment/fetch', { ...ids, attachmentId: 'nope' })).status).toBe(404)
    expect((await call(device, '/attachment/fetch', { threadId: 'x', messageId: 'y', attachmentId: 'att-1' })).status).toBe(404)
    expect((await call(device, '/attachment/fetch', { ...hidden, attachmentId: 'att-9' })).status).toBe(404)
    expect((await call(device, '/attachment/fetch', { ...big, attachmentId: 'att-big' })).status).toBe(413)
    expect(resolved).toEqual([])
    const past = await call(device, '/attachment/fetch', { ...ids, attachmentId: 'att-1', offset: attachmentBytes.length + 1 })
    expect(past.status).toBe(400)
  })

  it('passes on the reason when the mail server will not give the file', async () => {
    const ids = storeMessage({
      id: 'a5',
      subject: 'Plan',
      attachments: [{ ...pdf('att-1', 2048), filename: 'broken.pdf' }]
    })
    const res = await call(await pair(), '/attachment/fetch', { ...ids, attachmentId: 'att-1' })
    expect(res.status).toBe(502)
    expect(res.json.error).toBe('Could not download attachment from IMAP server.')
  })

  it('answers "not available" when the desktop has not offered file access', async () => {
    const bare = new CompanionBridge(db, { get: () => undefined, set: () => undefined } as never, {} as never, () => undefined)
    const reply = await (bare as unknown as { route(p: string, b: object): Promise<{ status: number }> }).route(
      '/attachment/fetch',
      {}
    )
    expect(reply.status).toBe(503)
  })
})

describe('Companion Bridge: sending with attachments', () => {
  const mail = { accountId: 'acc-work', to: ['sam@studio.example'], subject: 'Files', bodyText: 'Attached.' }

  it('sends uploaded files with the message and removes them afterwards', async () => {
    const device = await pair()
    const big = randomBytes(COMPANION_FILE_CHUNK_BYTES * 2 + 77)
    await upload(device, 'upload-aaaa-0001', Buffer.from('first file'))
    await upload(device, 'upload-aaaa-0002', big)
    expect(readFileSync(join(uploadDir, companionUploadStorageName(device.deviceId, 'upload-aaaa-0002'))).equals(big)).toBe(true)
    const res = await call(device, '/send', {
      ...mail,
      attachments: [
        { uploadId: 'upload-aaaa-0001', filename: 'notes.txt', mimeType: 'text/plain' },
        { uploadId: 'upload-aaaa-0002', filename: '..\\..\\evil/../photo.jpg', mimeType: 'not a type' }
      ]
    })
    expect(res.status).toBe(200)
    const atts = sent[0].attachments ?? []
    expect(atts.map((a) => [a.filename, a.mimeType, a.size])).toEqual([
      ['notes.txt', 'text/plain', 10],
      ['_.._evil_.._photo.jpg', 'application/octet-stream', big.length]
    ])
    expect(atts[0].id).toBe('first file')
    expect(atts.every((a) => a.localPath?.startsWith(uploadDir))).toBe(true)
    expect(readdirSync(uploadDir)).toEqual([])
  })

  it('never takes a path on the computer from the phone', async () => {
    const device = await pair()
    const secret = join(dir, 'secret.txt')
    writeFileSync(secret, 'private')
    for (const attachments of [
      [{ id: 'x', filename: 'secret.txt', mimeType: 'text/plain', size: 7, localPath: secret }],
      [{ uploadId: '../secret.txt', filename: 'secret.txt' }],
      [{ uploadId: 'upload-never-sent', filename: 'a.txt' }],
      'secret.txt'
    ]) {
      const res = await call(device, '/send', { ...mail, attachments })
      expect(res.status).toBe(400)
    }
    expect(sent).toEqual([])
  })

  it('refuses pieces out of order, bad ids, non-base64 data and more than 25 MB', async () => {
    const device = await pair()
    const data = Buffer.from('abc').toString('base64')
    expect((await call(device, '/attachment/upload', { uploadId: '../../x', offset: 0, data })).status).toBe(400)
    expect((await call(device, '/attachment/upload', { uploadId: 'upload-bbbb-0001', offset: 0, data: '<script>' })).status).toBe(400)
    expect((await call(device, '/attachment/upload', { uploadId: 'upload-bbbb-0001', offset: 5, data })).status).toBe(409)
    await upload(device, 'upload-bbbb-0001', Buffer.from('abc'))
    const gap = await call(device, '/attachment/upload', { uploadId: 'upload-bbbb-0001', offset: 9, data })
    expect(gap.status).toBe(409)
    expect(gap.json.received).toBe(3)
    const over = await call(device, '/attachment/upload', {
      uploadId: 'upload-bbbb-0002',
      offset: COMPANION_FILE_MAX_BYTES - 1,
      data
    })
    expect(over.status).toBe(413)
    // Starting again at 0 replaces what was there
    await upload(device, 'upload-bbbb-0001', Buffer.from('xy'))
    const scopedName = companionUploadStorageName(device.deviceId, 'upload-bbbb-0001')
    expect(readFileSync(join(uploadDir, scopedName), 'utf8')).toBe('xy')
    expect((await call(device, '/attachment/upload', { uploadId: 'upload-bbbb-0001', discard: true })).status).toBe(200)
    expect(existsSync(join(uploadDir, scopedName))).toBe(false)
  })

  it('limits how many files one message carries', async () => {
    const device = await pair()
    const attachments = []
    for (let i = 0; i < 11; i++) {
      const uploadId = `upload-cccc-00${String(i).padStart(2, '0')}`
      await upload(device, uploadId, Buffer.from('x'))
      attachments.push({ uploadId, filename: `f${i}.txt` })
    }
    expect((await call(device, '/send', { ...mail, attachments })).status).toBe(400)
    expect(sent).toEqual([])
  })

  it('keeps a failed send\'s files so the phone can try again', async () => {
    const device = await pair()
    await upload(device, 'upload-dddd-0001', Buffer.from('keep me'))
    sendResult = { ok: false, error: 'Mail server refused the message.' }
    const res = await call(device, '/send', { ...mail, attachments: [{ uploadId: 'upload-dddd-0001', filename: 'a.txt' }] })
    expect(res.status).toBe(500)
    expect(readdirSync(uploadDir)).toEqual([companionUploadStorageName(device.deviceId, 'upload-dddd-0001')])
  })

  it('clears out files a phone began sending days ago, but not ones a scheduled message still needs', async () => {
    const device = await pair()
    mkdirSync(uploadDir, { recursive: true })
    const old = new Date(Date.now() - 5 * DAY)
    for (const name of ['upload-old-abandoned', 'upload-old-scheduled']) {
      writeFileSync(join(uploadDir, name), 'x')
      utimesSync(join(uploadDir, name), old, old)
    }
    writeFileSync(join(uploadDir, 'not-an-upload.txt'), 'x')
    db.insertScheduledEmail({
      id: 'sched-1',
      accountId: 'acc-work',
      to: ['sam@studio.example'],
      cc: [],
      bcc: [],
      subject: 'Later',
      bodyHtml: '<p>Later</p>',
      bodyText: 'Later',
      attachments: [
        { id: 'upload-x', filename: 'a.txt', mimeType: 'text/plain', size: 1, localPath: join(uploadDir, 'upload-old-scheduled') }
      ],
      sendAt: Date.now() + DAY,
      status: 'pending',
      attempts: 0
    })
    await upload(device, 'upload-eeee-0001', Buffer.from('new'))
    await new Promise((r) => setTimeout(r, 150))
    expect(readdirSync(uploadDir).sort()).toEqual(
      ['not-an-upload.txt', companionUploadStorageName(device.deviceId, 'upload-eeee-0001'), 'upload-old-scheduled'].sort()
    )
  })
})

describe('Companion Bridge: scheduled send', () => {
  const mail = { accountId: 'acc-work', to: ['sam@studio.example'], subject: 'Later', bodyText: 'See you then.' }

  it('passes the send time on and keeps the files of a message that is waiting', async () => {
    const device = await pair()
    await upload(device, 'upload-ffff-0001', Buffer.from('agenda'))
    sendResult = { ok: true, scheduledId: 'sched-9' }
    const sendAt = Date.now() + 3 * 3600_000
    const res = await call(device, '/send', {
      ...mail,
      scheduleAt: sendAt,
      attachments: [{ uploadId: 'upload-ffff-0001', filename: 'agenda.txt', mimeType: 'text/plain' }]
    })
    expect(res.status).toBe(200)
    expect(res.json.scheduledId).toBe('sched-9')
    expect(sent[0].scheduleAt).toBe(sendAt)
    expect(readdirSync(uploadDir)).toEqual([companionUploadStorageName(device.deviceId, 'upload-ffff-0001')])
  })

  it('sends at once when the time has passed and refuses a time over a year away or one that is not a number', async () => {
    const device = await pair()
    expect((await call(device, '/send', { ...mail, scheduleAt: Date.now() - 1000 })).status).toBe(200)
    expect(sent[0].scheduleAt).toBeUndefined()
    expect((await call(device, '/send', { ...mail, scheduleAt: Date.now() + 400 * DAY })).status).toBe(400)
    expect((await call(device, '/send', { ...mail, scheduleAt: 'tomorrow' })).status).not.toBe(200)
    expect(sent).toHaveLength(1)
  })

  it('lists waiting messages of shared accounts and cancels one, removing its uploaded file', async () => {
    const device = await pair()
    mkdirSync(uploadDir, { recursive: true })
    const filePath = join(uploadDir, 'upload-gggg-0001')
    writeFileSync(filePath, 'x')
    const base = {
      to: ['sam@studio.example'],
      cc: [],
      bcc: [],
      bodyHtml: '<p>Hello   there</p>',
      bodyText: 'Hello   there',
      status: 'pending' as const,
      attempts: 0
    }
    db.insertScheduledEmail({
      ...base,
      id: 'sched-1',
      accountId: 'acc-work',
      subject: 'Friday update',
      sendAt: Date.now() + DAY,
      attachments: [{ id: 'upload-gggg-0001', filename: 'a.txt', mimeType: 'text/plain', size: 1, localPath: filePath }]
    })
    db.insertScheduledEmail({ ...base, id: 'sched-off', accountId: 'acc-off', subject: 'Hidden', sendAt: Date.now() + DAY })
    const list = await call(device, '/scheduled/list')
    expect(list.json.scheduled).toEqual([
      expect.objectContaining({
        id: 'sched-1',
        accountId: 'acc-work',
        subject: 'Friday update',
        preview: 'Hello there',
        status: 'pending',
        attachmentCount: 1
      })
    ])
    // The message text and file paths stay on the desktop
    expect(JSON.stringify(list.json)).not.toContain('localPath')
    expect((await call(device, '/scheduled/cancel', { id: 'sched-off' })).status).toBe(404)
    expect((await call(device, '/scheduled/cancel', { id: 'missing' })).status).toBe(404)
    // On its way to the mail server: nothing is taken back, and its file is kept
    sendingNow = true
    expect((await call(device, '/scheduled/cancel', { id: 'sched-1' })).status).toBe(409)
    expect(db.getScheduledEmail('sched-1')?.status).toBe('pending')
    expect(existsSync(filePath)).toBe(true)
    sendingNow = false
    expect((await call(device, '/scheduled/cancel', { id: 'sched-1' })).status).toBe(200)
    expect(db.getScheduledEmail('sched-1')?.status).toBe('cancelled')
    expect(existsSync(filePath)).toBe(false)
    expect((await call(device, '/scheduled/cancel', { id: 'sched-1' })).status).toBe(409)
    expect((await call(device, '/scheduled/list')).json.scheduled).toEqual([])
  })
})

describe('Companion Bridge: contacts and snippets', () => {
  it('suggests people the account has written to', async () => {
    const raw = (db as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
    const insert = raw.prepare(
      'INSERT INTO contacts (email, name, sent_count, received_count, last_contacted_at, dismissed) VALUES (?, ?, ?, ?, ?, 0)'
    )
    const link = raw.prepare('INSERT INTO contact_accounts (email, account_id) VALUES (?, ?)')
    const account = db.listAccounts().find((a) => a.isEnabled && !a.isDemo)!.id
    const add = { run: (email: string, ...rest: unknown[]) => (insert.run(email, ...rest), link.run(email, account)) }
    add.run('sam@studio.example', 'Sam Rivera', 5, 2, Date.now())
    add.run('samira@partner.example', 'Samira Cole', 1, 0, Date.now() - DAY)
    add.run('priya@studio.example', 'Priya Nair', 3, 0, Date.now())
    const device = await pair()
    const res = await call(device, '/contacts/search', { query: 'sam', limit: 5 })
    expect(res.status).toBe(200)
    const contacts = res.json.contacts as Array<{ email: string; name: string }>
    expect(contacts.map((c) => c.email).sort()).toEqual(['sam@studio.example', 'samira@partner.example'])
    expect(contacts.find((c) => c.email === 'sam@studio.example')?.name).toBe('Sam Rivera')
    const capped = await call(device, '/contacts/search', { query: '', limit: 500 })
    expect((capped.json.contacts as unknown[]).length).toBeLessThanOrEqual(12)
  })

  it('saves, changes, lists and deletes snippets shared with the desktop', async () => {
    const device = await pair()
    const snippet = { id: 'snip-1', title: 'Thanks', shortcut: ';ty', body: 'Thanks for the update.' }
    const saved = await call(device, '/snippets/save', { snippet })
    expect(saved.json.snippets).toEqual([snippet])
    await call(device, '/snippets/save', { snippet: { ...snippet, body: 'Thank you!' } })
    expect((await call(device, '/snippets/list')).json.snippets).toEqual([{ ...snippet, body: 'Thank you!' }])
    expect(db.listSnippets()).toHaveLength(1)
    for (const bad of [
      { ...snippet, id: '' },
      { ...snippet, id: 'has space' },
      { ...snippet, title: '   ' },
      { ...snippet, body: '' },
      { ...snippet, title: 'x'.repeat(121) },
      { ...snippet, body: 'x'.repeat(20_001) }
    ]) {
      expect((await call(device, '/snippets/save', { snippet: bad })).status).toBe(400)
    }
    expect((await call(device, '/snippets/delete', { id: 'snip-1' })).json.snippets).toEqual([])
    expect((await call(device, '/snippets/delete', {})).status).toBe(400)
  })
})

describe('Companion Bridge: structured search', () => {
  it('lays the chips over what was typed', () => {
    const parsed = applySearchFilters(parseNaturalLanguageSearch('budget'), {
      from: ' jordan@partner.example ',
      folder: 'Archive',
      hasAttachment: true,
      after: 1000,
      before: 2000,
      isUnread: 'yes',
      unknown: 1
    })
    expect(parsed).toMatchObject({
      textQuery: 'budget',
      from: 'jordan@partner.example',
      folder: 'Archive',
      hasAttachment: true,
      afterDate: 1000,
      beforeDate: 2000
    })
    expect(parsed.isUnread).toBeUndefined()
    const untouched = parseNaturalLanguageSearch('budget')
    expect(applySearchFilters(untouched, null)).toBe(untouched)
    expect(applySearchFilters(untouched, { after: -5, before: 'soon', from: 7 })).toMatchObject({ textQuery: 'budget' })
  })

  it('finds mail by text, sender, attachment, date range and folder, in shared accounts only', async () => {
    const now = Date.now()
    const budget = storeMessage({ id: 's1', subject: 'Budget review', body: 'Budget numbers attached', attachments: [pdf('att-1', 10)], date: now - 2 * DAY })
    const lunch = storeMessage({ id: 's2', subject: 'Lunch', body: 'Budget for lunch?', from: { name: 'Sam Rivera', email: 'sam@studio.example' }, date: now - 40 * DAY })
    const filed = storeMessage({ id: 's3', subject: 'Budget archive copy', folderRole: 'archive', folderName: 'Archive', date: now - 3 * DAY })
    storeMessage({ id: 's4', subject: 'Budget binned', folderRole: 'trash', folderName: 'Trash' })
    storeMessage({ id: 's5', accountId: 'acc-off', subject: 'Budget for the old account' })
    const device = await pair()
    const ids = async (body: Record<string, unknown>): Promise<string[]> => {
      const res = await call(device, '/search', body)
      expect(res.status).toBe(200)
      return [...(res.json.threadIds as string[])].sort()
    }
    expect(await ids({ query: 'budget' })).toEqual([budget.threadId, lunch.threadId, filed.threadId].sort())
    expect(await ids({ query: 'budget', filters: { hasAttachment: true } })).toEqual([budget.threadId])
    expect(await ids({ query: 'budget', filters: { from: 'sam@studio.example' } })).toEqual([lunch.threadId])
    expect(await ids({ query: 'budget', filters: { after: now - 7 * DAY } })).toEqual([budget.threadId, filed.threadId].sort())
    expect(await ids({ query: 'budget', filters: { before: now - 30 * DAY } })).toEqual([lunch.threadId])
    expect(await ids({ query: 'budget', filters: { folder: 'archive' } })).toEqual([filed.threadId])
    // Chips alone are a search too
    expect(await ids({ query: '', filters: { hasAttachment: true } })).toEqual([budget.threadId])
    // Naming only accounts that are not shared, or none, finds nothing and says why, instead of searching the others
    for (const accountIds of [['acc-off'], []]) {
      expect(await ids({ query: 'budget', accountIds })).toEqual([])
      expect((await call(device, '/search', { query: 'budget', accountIds })).json.notice).toMatch(/None of the accounts/)
    }
    expect(await ids({ query: '' })).toEqual([])
  })

  it('sends each found conversation in full so the phone can open it', async () => {
    const hit = storeMessage({ id: 's6', subject: 'Contract draft', body: 'Signed contract inside', attachments: [pdf('att-7', 10)] })
    const res = await call(await pair(), '/search', { query: 'contract' })
    const threads = res.json.threads as Array<{ id: string; messages: Array<{ id: string; bodyText: string; attachments: unknown[] }> }>
    expect(threads).toHaveLength(1)
    expect(threads[0].id).toBe(hit.threadId)
    expect(threads[0].messages[0]).toMatchObject({ id: hit.messageId, bodyText: 'Signed contract inside' })
    expect(threads[0].messages[0].attachments).toEqual([
      expect.objectContaining({ id: 'att-7', filename: 'Q3 plan.pdf', size: 10 })
    ])
    expect(res.json.truncated).toBe(false)
  })
})

describe('Companion Bridge: trusted picture senders', () => {
  it('accepts an address or a domain and nothing else', () => {
    expect(cleanTrustedSender(' News@Shop.Example ')).toBe('news@shop.example')
    expect(cleanTrustedSender('shop.example')).toBe('shop.example')
    for (const bad of ['', 'shop', 'a b@shop.example', 'news@shop', '<news@shop.example>', 'x'.repeat(260) + '@a.example', 7, null]) {
      expect(cleanTrustedSender(bad)).toBe('')
    }
  })

  it('adds to and removes from the list the desktop reader uses', async () => {
    const device = await pair()
    const start = await call(device, '/image-trust/list')
    expect(start.json).toMatchObject({ senders: [], blockRemoteImages: true })
    expect((await call(device, '/image-trust/add', { sender: 'News@Shop.example' })).json.senders).toEqual(['news@shop.example'])
    await call(device, '/image-trust/add', { sender: 'news@shop.example' })
    await call(device, '/image-trust/add', { sender: 'partner.example' })
    expect(db.getSettings().privacy.trustedImageSenders).toEqual(['news@shop.example', 'partner.example'])
    expect((await call(device, '/image-trust/add', { sender: 'not an address' })).status).toBe(400)
    expect((await call(device, '/image-trust/remove', { sender: 'news@shop.example' })).json).toMatchObject({
      senders: ['partner.example'],
      blockRemoteImages: true
    })
    expect(db.getSettings().privacy.trustedImageSenders).toEqual(['partner.example'])
    // Other privacy choices are left as they were
    expect(db.getSettings().privacy.blockRemoteImages).toBe(true)
  })

  it('updates blockRemoteImages via /image-trust/policy and reflects it in /image-trust/list', async () => {
    const device = await pair()
    expect((await call(device, '/image-trust/policy', { blockRemoteImages: 'no' })).status).toBe(400)
    const allowRes = await call(device, '/image-trust/policy', { blockRemoteImages: false })
    expect(allowRes.status).toBe(200)
    expect(allowRes.json).toMatchObject({ ok: true, blockRemoteImages: false })
    expect(db.getSettings().privacy.blockRemoteImages).toBe(false)
    expect((await call(device, '/image-trust/list')).json).toMatchObject({ blockRemoteImages: false })

    const blockRes = await call(device, '/image-trust/policy', { blockRemoteImages: true })
    expect(blockRes.status).toBe(200)
    expect(blockRes.json).toMatchObject({ ok: true, blockRemoteImages: true })
    expect(db.getSettings().privacy.blockRemoteImages).toBe(true)
  })
})

describe('Companion Bridge: sending synced drafts', () => {
  it('preserves rich HTML, keeps selected non-inline attachments, and forwards draft cleanup IDs', async () => {
    const device = await pair()
    const inlineImg: Attachment = {
      id: 'att-inline',
      messageId: '',
      filename: 'photo.png',
      mimeType: 'image/png',
      size: 512,
      isInline: true,
      remoteAttachmentId: 'part-inline'
    }
    const keptDoc = pdf('att-keep', 2048)
    const droppedDoc: Attachment = { ...pdf('att-drop', 1024), filename: 'Old notes.pdf' }
    const richHtml = '<div><h2>Update</h2><img src="data:image/png;base64,AAAA" /></div>'
    const draft = storeMessage({
      id: 'draft-1',
      subject: 'Trip photos',
      body: 'Update',
      bodyHtml: richHtml,
      folderRole: 'drafts',
      isDraft: false,
      attachments: [inlineImg, keptDoc, droppedDoc]
    })

    const res = await call(device, '/send', {
      accountId: 'acc-work',
      to: ['sam@studio.example'],
      subject: 'Trip photos',
      bodyText: 'Update',
      draftThreadId: draft.threadId,
      draftMessageId: draft.messageId,
      preserveDraftHtml: true,
      keepDraftAttachmentIds: ['att-keep', 'att-inline']
    })
    expect(res.status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      accountId: 'acc-work',
      bodyHtml: richHtml,
      draftThreadId: draft.threadId,
      draftRemoteId: 'remote-draft-1'
    })
    expect(sent[0].attachments).toEqual([
      expect.objectContaining({
        filename: 'Q3 plan.pdf',
        size: 2048,
        remoteMessageId: 'remote-draft-1',
        remoteAttachmentId: 'part-2'
      })
    ])
  })

  it('uses edited text when preserveDraftHtml is false and keeps multi-message threads intact', async () => {
    const device = await pair()
    const root = storeMessage({ id: 'thread-root', subject: 'Re: Plans', body: 'Original message', folderRole: 'inbox' })
    const replyDraft = storeMessage({
      id: 'reply-draft',
      threadId: root.threadId,
      subject: 'Re: Plans',
      body: 'Old draft text',
      bodyHtml: '<p>Old <b>rich</b> draft</p>',
      folderRole: 'drafts',
      date: Date.now()
    })

    const res = await call(device, '/send', {
      accountId: 'acc-work',
      to: ['jordan@partner.example'],
      subject: 'Re: Plans',
      bodyText: 'Updated reply text',
      draftThreadId: replyDraft.threadId,
      draftMessageId: replyDraft.messageId,
      preserveDraftHtml: false
    })
    expect(res.status).toBe(200)
    expect(sent[0]).toMatchObject({
      threadId: root.threadId,
      draftRemoteId: 'remote-reply-draft',
      bodyText: 'Updated reply text',
      bodyHtml: '<p>Updated reply text</p>'
    })
    expect(sent[0].draftThreadId).toBeUndefined()
  })

  it('rejects non-draft messages or drafts from another account', async () => {
    const device = await pair()
    const inboxMsg = storeMessage({ id: 'inbox-1', subject: 'Hello', folderRole: 'inbox' })
    const otherDraft = storeMessage({ id: 'other-draft', accountId: 'acc-off', subject: 'Private', folderRole: 'drafts' })

    const r1 = await call(device, '/send', {
      accountId: 'acc-work',
      to: ['sam@studio.example'],
      subject: 'Hello',
      bodyText: 'Hi',
      draftThreadId: inboxMsg.threadId,
      draftMessageId: inboxMsg.messageId
    })
    expect(r1.status).toBe(404)

    const r2 = await call(device, '/send', {
      accountId: 'acc-work',
      to: ['sam@studio.example'],
      subject: 'Private',
      bodyText: 'Hi',
      draftThreadId: otherDraft.threadId,
      draftMessageId: otherDraft.messageId
    })
    expect(r2.status).toBe(404)
    expect(sent).toHaveLength(0)
  })
})
