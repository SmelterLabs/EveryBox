import { beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleParser, type Attachment } from 'mailparser'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

// expo-sqlite's sync API over Node's built-in node:sqlite
let raw: DatabaseSync
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab) }))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => {
    raw = new DatabaseSync(':memory:')
    const all = (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[]))
    return {
      execSync: (sql: string) => raw.exec(sql),
      runSync: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as never[])),
      getAllSync: all,
      getFirstSync: (sql: string, params?: unknown[]) => all(sql, params)[0] ?? null,
      withTransactionSync: (fn: () => void) => {
        raw.exec('BEGIN;')
        fn()
        raw.exec('COMMIT;')
      },
      closeSync: () => raw.close()
    }
  },
  deleteDatabaseSync: () => undefined
}))
const native = vi.hoisted(() => ({
  getSecret: async () => 'ab'.repeat(32),
  setSecret: async () => true,
  sendImapMessage: vi.fn(async () => ({ ok: true })),
  applyImapMutation: vi.fn(async () => ({ ok: true })),
  applyImapMutations: vi.fn(),
  syncImapAccount: vi.fn(),
  showMailNotification: vi.fn(async () => true)
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => native)
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({ getValidOAuthAccessToken: async () => 'test-access-token' }))
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({
  discardPickedFiles: vi.fn(),
  readFileBase64: async () => Buffer.from('picked file').toString('base64'),
  readFileChunkBase64: vi.fn()
}))
const companionSend = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({ sendCompanionMessageWithExtras: companionSend }))

const db = await import('../apps/mobile/src/db/mobileDatabase')
const { flushAccountQueue, syncSingleAccount } = await import('../apps/mobile/src/sync/syncCoordinator')
const { draftKeepsHtml, draftSendProblem } = await import('../apps/mobile/src/data/composeLogic')

const b64 = (text: string) => Buffer.from(text).toString('base64url')
const HTML = '<h1>Plán</h1><img src="cid:logo@x"><img src="cid:bare"><p>See the file.</p>'
const file = (filename: string, mimeType: string, attachmentId: string, cid?: string) => ({
  filename,
  mimeType,
  body: { attachmentId, size: 9 },
  headers: cid ? [{ name: 'Content-ID', value: `<${cid}>` }] : []
})
const draftPayload = {
  mimeType: 'multipart/mixed',
  parts: [
    { mimeType: 'text/plain', body: { data: b64('Plan') } },
    { mimeType: 'text/html', body: { data: b64(HTML) } },
    file('logo.png', 'image/png', 'a-logo', 'logo@x'),
    file('', 'image/png', 'a-bare', 'bare'),
    file('report.pdf', 'application/pdf', 'a-one'),
    file('report.pdf', 'application/pdf', 'a-two')
  ]
}
const LOGO = { index: 0, filename: 'logo.png', size: 9 }
const FIRST = { index: 1, filename: 'report.pdf', size: 9 }
const SECOND = { index: 2, filename: 'report.pdf', size: 9 }

/** Stands in for Gmail; `fail` answers a request with an error status. Returns what was sent and removed. */
function gmail(fail: (path: string) => number | undefined = () => undefined) {
  const seen = { sent: [] as string[], removed: [] as string[] }
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const path = String(input).split('/users/me')[1]
    const status = fail(path)
    if (status) return new Response('no', { status })
    const json = (body: unknown) => new Response(JSON.stringify(body))
    const wanted = /\/attachments\/(.+)$/.exec(path)
    if (wanted) return json({ data: b64(`bytes of ${wanted[1]}`) })
    if (path === '/messages/send') {
      seen.sent.push(Buffer.from(JSON.parse(String(init?.body)).raw, 'base64url').toString())
      return json({ id: 'sent' })
    }
    if (path === '/profile') return json({})
    if (path.startsWith('/drafts?')) return json({ drafts: [{ id: 'd1', message: { id: '5' } }] })
    if (init?.method === 'DELETE' || path.endsWith('/trash')) {
      seen.removed.push(path)
      return json({})
    }
    if (path === '/messages/5?format=full') return json({ payload: draftPayload })
    return new Response('unexpected', { status: 500 })
  })
  return seen
}

const storeAccount = (id: string, provider: string) =>
  raw
    .prepare("INSERT INTO accounts (id, provider, name, email, color, icon, is_enabled, imap_host, username) VALUES (?, ?, ?, ?, '#000', 'mail', 1, 'mail.example.com', ?)")
    .run(id, provider, id, `${id}@example.com`, id)

const storeDraft = (accountId: string) => {
  const common = { accountId, subject: 'Plan', snippet: 'Plan', isRead: true, isStarred: false, isReplied: false, folderRole: 'drafts' }
  const thread = { ...common, id: `${accountId}::t`, latestFromName: 'Me', latestFromEmail: 'me@example.com', lastMessageAt: 1, messageCount: 1, hasAttachments: true, category: 'people', trackersBlocked: 0 }
  const message = {
    ...common,
    id: `${accountId}|5`,
    threadId: thread.id,
    remoteUid: 5,
    remoteId: '5',
    remoteFolder: 'Drafts',
    messageIdHeader: '',
    fromName: 'Me',
    fromEmail: 'me@example.com',
    toLabel: '',
    bodyText: 'Plan',
    bodyHtml: HTML,
    attachmentsJson: JSON.stringify([{ filename: 'report.pdf', size: 9 }]),
    sentAt: 1,
    isSelf: true
  }
  db.upsertSyncedThreadsAndMessages([thread] as never, [message] as never)
}
const queue = (accountId: string, draft: object, extra: object = {}, draftAccount = accountId) =>
  db.enqueueSendEmail({
    accountId,
    to: ['pat@example.org'],
    subject: 'Plan',
    bodyText: 'Plan',
    sourceDraft: { threadId: `${draftAccount}::t`, messageId: `${draftAccount}|5`, ...draft },
    ...extra
  })
const draftStored = (accountId: string) => db.loadThreadMessages(`${accountId}::t`).length === 1
const queueStatus = () => raw.prepare('SELECT status FROM offline_queue').all().map((r) => r.status)
const contents = (list: Attachment[]) => list.map((a) => [a.filename, a.content.toString()])

beforeEach(async () => {
  await db.openMobileDb()
  for (const table of ['offline_queue', 'messages', 'threads', 'accounts']) raw.exec(`DELETE FROM ${table};`)
  for (const [id, provider] of [['g', 'gmail'], ['ms', 'microsoft'], ['i', 'imap'], ['c', 'companion']]) storeAccount(id, provider)
  vi.clearAllMocks()
})

describe('a draft that is on its way out', () => {
  it('is named until it has gone, so it cannot be sent a second time', async () => {
    gmail()
    storeDraft('g')
    expect(db.listDraftSends()).toEqual({})
    queue('g', { keepAttachments: [FIRST] })
    expect(db.listDraftSends()).toEqual({ 'g|5': 'sending' })
    await flushAccountQueue('g')
    expect(db.listDraftSends()).toEqual({})
  })

  it('is told apart from one this device holds for later, and offered again when it failed', async () => {
    gmail((p) => (p.startsWith('/messages/5?') ? 404 : undefined))
    storeDraft('g')
    queue('g', {}, { sendAfter: Date.now() + 60_000 })
    expect(db.listDraftSends()).toEqual({ 'g|5': 'scheduled' })
    raw.exec('DELETE FROM offline_queue;')
    queue('g', { preserveHtml: true, keepAttachments: [FIRST] })
    await flushAccountQueue('g')
    expect(queueStatus()).toEqual(['failed'])
    expect(db.listDraftSends()).toEqual({})
  })

  it('leaves the conversation it answered with the right number of messages', async () => {
    gmail()
    storeDraft('g')
    raw.exec("INSERT INTO messages (id, thread_id, account_id, remote_id, from_name, from_email, subject, snippet, body_text, sent_at, folder_role) VALUES ('g|4', 'g::t', 'g', '4', 'Dana', 'dana@example.org', 'Plan', 'Hi', 'Hi', 0, 'inbox');")
    raw.exec("UPDATE threads SET message_count = 2 WHERE id = 'g::t';")
    queue('g', { keepAttachments: [FIRST] })
    await flushAccountQueue('g')
    expect(db.loadThreadMessages('g::t').map((m) => m.id)).toEqual(['g|4'])
    expect(raw.prepare('SELECT message_count, folder_role FROM threads').get()).toEqual({ message_count: 1, folder_role: 'inbox' })
  })
})

describe('sending a saved draft from a Google account on the phone', () => {
  it('carries its HTML, pictures and files beside newly picked ones, then removes the draft', async () => {
    const seen = gmail()
    storeDraft('g')
    const picked = [{ uri: 'file:///p', name: 'new.txt', mimeType: 'text/plain', size: 11 }]
    queue('g', { preserveHtml: true, keepAttachments: [LOGO, FIRST, SECOND] }, { attachments: picked })
    expect(await flushAccountQueue('g')).toEqual({ flushed: 1, errors: [] })

    const mail = await simpleParser(seen.sent[0], { skipImageLinks: true })
    expect(mail.text?.trim()).toBe('Plan')
    expect(mail.html).toBe(HTML)
    const pictures = mail.attachments.filter((a) => a.related)
    expect(contents(pictures)).toEqual([['logo.png', 'bytes of a-logo'], ['image', 'bytes of a-bare']])
    expect(pictures.map((a) => a.cid)).toEqual(['logo@x', 'bare'])
    expect(contents(mail.attachments.filter((a) => !a.related))).toEqual([
      ['report.pdf', 'bytes of a-one'],
      ['report.pdf', 'bytes of a-two'],
      ['new.txt', 'picked file']
    ])
    expect(seen.removed).toEqual(['/drafts/d1'])
    expect(draftStored('g')).toBe(false)
  })

  it('leaves out what was removed, telling files of one name apart', async () => {
    const seen = gmail()
    storeDraft('g')
    queue('g', { preserveHtml: true, keepAttachments: [SECOND] })
    await flushAccountQueue('g')
    const mail = await simpleParser(seen.sent[0], { skipImageLinks: true })
    expect(contents(mail.attachments)).toEqual([['image', 'bytes of a-bare'], ['report.pdf', 'bytes of a-two']])
    expect(mail.html).toBe(HTML.replace('<img src="cid:logo@x">', ''))
  })

  it('keeps the files when the text was edited, and sends it as plain text', async () => {
    const seen = gmail()
    storeDraft('g')
    queue('g', { preserveHtml: false, keepAttachments: [LOGO] }, { bodyText: 'New text' })
    await flushAccountQueue('g')
    const mail = await simpleParser(seen.sent[0])
    expect(seen.sent[0]).not.toContain('text/html')
    expect(mail.text?.trim()).toBe('New text')
    expect(contents(mail.attachments)).toEqual([['logo.png', 'bytes of a-logo']])
  })

  it.each([
    ['the draft is gone', (p: string) => (p.startsWith('/messages/5?') ? 404 : undefined), 'failed', /changed or removed on another device.*not sent/],
    ['a file is gone', (p: string) => (p.endsWith('a-one') ? 404 : undefined), 'failed', /not sent and the draft was not deleted/],
    ['Gmail is down', (p: string) => (p.endsWith('a-one') ? 503 : undefined), 'pending', /503/]
  ])('sends and deletes nothing when %s', async (_label, fail, status, reason) => {
    const seen = gmail(fail)
    storeDraft('g')
    queue('g', { preserveHtml: true, keepAttachments: [FIRST] })
    const { flushed, errors } = await flushAccountQueue('g')
    expect(flushed).toBe(0)
    expect(errors[0]).toMatch(reason)
    expect(seen).toEqual({ sent: [], removed: [] })
    expect(draftStored('g')).toBe(true)
    expect(queueStatus()).toEqual([status])
  })

  it('refuses a message an older version queued without naming the files of its draft', async () => {
    const seen = gmail()
    storeDraft('g')
    queue('g', { keepAttachmentIds: [] })
    expect((await flushAccountQueue('g')).errors[0]).toMatch(/Open the draft and send it again/)
    expect(seen).toEqual({ sent: [], removed: [] })
  })

  it('announces a draft that could not be sent during a sync, when no one is looking', async () => {
    gmail((p) => (p.startsWith('/messages/5?') ? 404 : 500))
    storeDraft('g')
    queue('g', { preserveHtml: true, keepAttachments: [] })
    await syncSingleAccount(db.listAccounts().find((a) => a.id === 'g')!).catch(() => undefined)
    expect(native.showMailNotification).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'g::t', senderName: 'Message not sent', snippet: expect.stringMatching(/^To pat@example\.org\. .*not deleted/) })
    )
  })
})

describe('sending a saved draft from other accounts', () => {
  it.each(['i', 'ms'])('is refused when account "%s" would lose its files or formatting', async (id) => {
    const seen = gmail()
    storeDraft(id)
    queue(id, { keepAttachments: [FIRST] })
    queue(id, { preserveHtml: true, keepAttachments: [] })
    const { errors } = await flushAccountQueue(id)
    expect(errors.sort()).toEqual([expect.stringMatching(/cannot send the files/), expect.stringMatching(/cannot send the formatting/)])
    expect(native.sendImapMessage).not.toHaveBeenCalled()
    expect(native.applyImapMutation).not.toHaveBeenCalled()
    expect(seen).toEqual({ sent: [], removed: [] })
    expect(draftStored(id)).toBe(true)
  })

  it('still sends a plain draft over IMAP and removes it', async () => {
    storeDraft('i')
    queue('i', { keepAttachments: [] })
    expect(await flushAccountQueue('i')).toEqual({ flushed: 1, errors: [] })
    expect(native.applyImapMutation).toHaveBeenCalledWith(expect.anything(), 'delete', 'Drafts', 5, null)
    expect(draftStored('i')).toBe(false)
  })

  it('never deletes by the number of a draft that is in another account', async () => {
    storeDraft('g')
    queue('i', { keepAttachments: [] }, {}, 'g')
    expect(await flushAccountQueue('i')).toEqual({ flushed: 1, errors: [] })
    expect(native.applyImapMutation).not.toHaveBeenCalled()
    expect(draftStored('g')).toBe(true)
  })

  it('names the kept files to a paired desktop by id, as before', async () => {
    storeDraft('c')
    queue('c', { preserveHtml: true, keepAttachmentIds: ['att-1'], keepAttachments: [FIRST] })
    expect(await flushAccountQueue('c')).toEqual({ flushed: 1, errors: [] })
    expect(companionSend).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ draftThreadId: 't', draftMessageId: '5', preserveDraftHtml: true, keepDraftAttachmentIds: ['att-1'] })
    )
    expect(draftStored('c')).toBe(false)
  })
})

describe('what the composer says before a saved draft is queued', () => {
  it('sends a draft of plain paragraphs from accounts that send plain text from the phone', () => {
    for (const provider of ['imap', 'microsoft']) {
      const problem = (html: string): string | null =>
        draftSendProblem({ id: 'a', provider }, { threadId: 'a::t', messageId: 'a|m', preserveHtml: draftKeepsHtml(provider, html) })
      expect(problem('<html><body><p>Only text</p></body></html>')).toBeNull()
      expect(problem('<p style="color:red">Styled</p>')).toMatch(/cannot send the formatting/)
    }
    for (const provider of ['gmail', 'companion']) expect(draftKeepsHtml(provider, '<p>Only text</p>')).toBe(true)
  })

  it('allows what the account can send and names the reason for the rest', () => {
    const draft = { threadId: 'g::t', messageId: 'g|5' }
    const keepAttachments = [FIRST]
    expect(draftSendProblem({ id: 'g', provider: 'gmail' }, { ...draft, preserveHtml: true, keepAttachments })).toBeNull()
    expect(draftSendProblem({ id: 'g', provider: 'companion' }, { ...draft, preserveHtml: true, keepAttachments })).toBeNull()
    expect(draftSendProblem({ id: 'g', provider: 'imap' }, { ...draft, keepAttachments: [] })).toBeNull()
    expect(draftSendProblem({ id: 'other', provider: 'gmail' }, { ...draft, keepAttachments })).toMatch(/account the draft is in/)
    expect(draftSendProblem({ id: 'g', provider: 'gmail' }, { ...draft, keepAttachments }, 10 * 1024 * 1024)).toMatch(/up to 10 MB/)
  })
})
