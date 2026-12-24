import { beforeEach, describe, expect, it, vi } from 'vitest'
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
      }
    }
  },
  deleteDatabaseSync: () => undefined
}))

// The device's files by address, and the folders the app may use
const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-file-system/next', () => {
  const join = (parts: unknown[]) =>
    parts.map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri).replace(/\/$/, '')).join('/')
  class File {
    uri: string
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
    get exists() {
      return disk.has(this.uri)
    }
    get size() {
      return disk.get(this.uri)?.length ?? null
    }
    delete() {
      disk.delete(this.uri)
    }
    move(to: File) {
      disk.set(to.uri, disk.get(this.uri)!)
      disk.delete(this.uri)
      this.uri = to.uri
    }
  }
  class Directory {
    uri: string
    exists = true
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
    list() {
      return [...disk.keys()].filter((uri) => uri.startsWith(`${this.uri}/`)).map((uri) => new File(uri))
    }
  }
  return { File, Directory, Paths: { cache: { uri: 'file:///cache' }, document: { uri: 'file:///files' } } }
})
vi.mock('expo-file-system', () => ({
  EncodingType: { Base64: 'base64' },
  readAsStringAsync: async (uri: string) => {
    if (!disk.has(uri)) throw new Error(`File '${uri}' isn't readable.`)
    return Buffer.from(disk.get(uri)!).toString('base64')
  }
}))
vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: 'file:///cache/picker/plan b.txt', name: 'plan b.txt', mimeType: 'text/plain' }] })
}))
vi.mock('expo-intent-launcher', () => ({}))
vi.mock('expo-sharing', () => ({}))
vi.mock('react-native', () => ({ PermissionsAndroid: {} }))

const native = vi.hoisted(() => ({
  getSecret: async () => 'ab'.repeat(32),
  setSecret: async () => true,
  sendImapMessage: vi.fn(),
  applyImapMutation: vi.fn(async () => ({ ok: true })),
  syncImapAccount: vi.fn(async () => ({ ok: true, specialFolders: {}, folderStates: {}, messages: [] })),
  showMailNotification: vi.fn(async () => true),
  configureBackgroundSync: vi.fn(async () => true),
  ensureNotificationChannels: vi.fn(async () => true),
  setInstantNotifications: vi.fn(async () => true),
  mailCheckFinished: vi.fn()
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => native)
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({ getValidOAuthAccessToken: async () => 'test-access-token' }))
const companionSend = vi.hoisted(() => vi.fn())
vi.mock('../apps/mobile/src/sync/companionClient', () => ({ sendCompanionMessageWithExtras: companionSend }))
vi.mock('../apps/mobile/src/sync/calendarSync', () => ({ syncAllCalendars: async () => ({ errors: [] }) }))

const db = await import('../apps/mobile/src/db/mobileDatabase')
const { flushAccountQueue } = await import('../apps/mobile/src/sync/syncCoordinator')
const { checkMailQuietly, useMobileStore } = await import('../apps/mobile/src/store/useMobileStore')
const { pickFilesToAttach, sweepPickedFiles } = await import('../apps/mobile/src/data/attachmentFiles')
const { takeCompose } = await import('../apps/mobile/src/data/composeHandoff')
const { sendFailureReason } = await import('../apps/mobile/src/data/composeLogic')

/** Stands in for Gmail and Microsoft; `answer` gives a status for a send, or throws as a lost connection does. */
function online(answer: (path: string) => number) {
  const sends: string[] = []
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const path = String(input).replace(/^.*?\/me(?=\/)/, '')
    if (path.endsWith('/send') || path === '/sendMail') {
      const raw = init?.body ? JSON.parse(String(init.body)).raw : undefined
      sends.push(raw ? Buffer.from(raw, 'base64url').toString() : path)
      return new Response('{}', { status: answer(path) })
    }
    if (path.startsWith('/messages?$filter')) return new Response('{"value":[{"id":"parent"}]}')
    return new Response('{"id":"x"}')
  })
  return sends
}
const lost = () => {
  throw new TypeError('Network request failed')
}
const queue = (accountId: string, extra: object = {}) =>
  db.enqueueSendEmail({ accountId, to: ['pat@example.org'], subject: 'Plan', bodyText: 'Hello Pat', ...extra })
const rows = () => raw.prepare('SELECT id, status, attempts FROM offline_queue').all().map((r) => ({ ...r }))
const store = () => useMobileStore.getState()
/** What the person sees after the app was closed and opened again. */
const reopen = async () => {
  useMobileStore.setState({ initialized: false, accounts: [], failedSends: [], toast: null })
  await store().initApp()
  return store().failedSends
}

beforeEach(async () => {
  await db.openMobileDb()
  for (const table of ['offline_queue', 'drafts', 'accounts']) raw.exec(`DELETE FROM ${table};`)
  for (const [id, provider] of [['g', 'gmail'], ['ms', 'microsoft'], ['i', 'imap'], ['c', 'companion']]) {
    raw
      .prepare("INSERT INTO accounts (id, provider, name, email, color, icon, is_enabled, imap_host, username) VALUES (?, ?, ?, ?, '#000', 'mail', 1, 'mail.example.com', ?)")
      .run(id, provider, id, `${id}@example.com`, id)
  }
  disk.clear()
  vi.clearAllMocks()
  native.sendImapMessage.mockReset().mockResolvedValue({ ok: true })
  companionSend.mockReset().mockResolvedValue({})
  online(() => 200)
  await reopen()
})

describe('a message that failed for good', () => {
  it('is announced by a mail check, listed with who it was to and why, and still there after a restart', async () => {
    online(() => 400)
    queue('g', { cc: ['sam@example.org'] })
    await checkMailQuietly({ accountId: 'g' })

    const seen = [expect.objectContaining({ maybeSent: false, reason: 'Google did not accept the message (error 400).', message: expect.objectContaining({ to: ['pat@example.org'], bodyText: 'Hello Pat' }) })]
    expect(store().failedSends).toEqual(seen)
    expect(native.showMailNotification).toHaveBeenCalledTimes(1)
    expect(native.showMailNotification).toHaveBeenCalledWith(
      expect.objectContaining({ senderName: 'Message not sent', snippet: 'To pat@example.org. Google did not accept the message (error 400).' })
    )
    expect(await reopen()).toEqual(seen)

    // The person's own try says it just as plainly
    store().retryFailedSend(store().failedSends[0].id)
    await vi.waitFor(() => expect(store().toast?.message).toBe('Message not sent. Google did not accept the message (error 400).'))
  })

  it('raises no alarm while the app will still try by itself, and one when it gives up', async () => {
    vi.stubGlobal('fetch', lost)
    queue('g')
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(native.showMailNotification).not.toHaveBeenCalled()
      expect(db.listFailedSends()).toEqual([])
      raw.exec('UPDATE offline_queue SET next_retry_at = 0;')
      await checkMailQuietly({ accountId: 'g' })
    }
    expect(native.showMailNotification).toHaveBeenCalledTimes(1)
    expect(store().failedSends[0]).toMatchObject({ maybeSent: false, reason: expect.stringMatching(/could not be reached/) })
  })

  it('is sent again only when asked, once, with its files, under the same id', async () => {
    disk.set('file:///cache/picker/plan b.txt', 'the plan')
    const attachments = await pickFilesToAttach('any')
    online(() => 400)
    const id = queue('g', { attachments })
    await checkMailQuietly({ accountId: 'g' })
    // Android may clear the cache at any time
    for (const uri of [...disk.keys()]) if (uri.startsWith('file:///cache')) disk.delete(uri)
    await reopen()

    const sends = online(() => 200)
    await checkMailQuietly({ accountId: 'g' })
    expect(sends).toEqual([])
    store().retryFailedSend(id)
    store().retryFailedSend(id)
    await flushAccountQueue('g')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toContain(Buffer.from('the plan').toString('base64'))
    expect(rows()).toEqual([])
    expect(store().failedSends).toEqual([])
    expect(disk.size).toBe(0)
  })

  it('comes back as a draft with its files, and is no longer listed', async () => {
    const attachments = [{ uri: 'file:///files/outgoing/x', name: 'x', mimeType: 'text/plain', size: 1 }]
    disk.set(attachments[0].uri, 'x')
    online(() => 400)
    const id = queue('g', { bcc: ['quiet@example.org'], attachments, inReplyTo: '<a@example.org>', threadId: 'g::t' })
    await checkMailQuietly({ accountId: 'g' })
    expect(store().editFailedSend(id)).toEqual({ draftId: `draft-${id}` })
    expect(db.getDraft(`draft-${id}`)).toMatchObject({
      accountId: 'g', toText: 'pat@example.org', bccText: 'quiet@example.org', subject: 'Plan', bodyText: 'Hello Pat', inReplyTo: '<a@example.org>', threadId: 'g::t'
    })
    expect(takeCompose().attachments).toEqual(attachments)
    expect(await reopen()).toEqual([])
    expect(rows()).toEqual([])
  })

  it('gives way when the same saved draft is sent again', async () => {
    online(() => 400)
    const sourceDraft = { threadId: 'g::t', messageId: 'g|5', keepAttachments: [] }
    queue('g', { sourceDraft })
    queue('g', { subject: 'Another' })
    await checkMailQuietly({ accountId: 'g' })
    queue('g', { sourceDraft })
    expect(db.listFailedSends().map((f) => f.message.subject)).toEqual(['Another'])
  })
})

describe('a message whose confirmation was lost', () => {
  it.each([
    ['g', {}, () => void online(lost)],
    ['g', {}, () => void online(() => 502)],
    ['ms', {}, () => void online(lost)],
    // A reply goes out from a draft first; losing that answer must not lead to a second way of sending it
    ['ms', { inReplyTo: '<a@example.org>' }, () => void online(lost)],
    ['i', {}, () => void native.sendImapMessage.mockRejectedValue(new Error('Call was rejected.\n→ Caused by: The connection broke before the mail server confirmed this message, so it may have been sent.'))],
    ['c', {}, () => void companionSend.mockRejectedValue(new Error('The connection broke (x), so it may have been sent. Look in Sent before you send it again.'))]
  ])('is never repeated from account "%s" %j', async (accountId, extra, breakOff) => {
    breakOff()
    const id = queue(accountId, extra)
    await flushAccountQueue(accountId)
    const [failed] = db.listFailedSends()
    expect(failed).toMatchObject({ id, maybeSent: true, reason: expect.stringMatching(/may have been sent\. Look in Sent/) })

    const sends = online(() => 200)
    native.sendImapMessage.mockClear()
    companionSend.mockClear()
    expect(db.retryFailedSend(id)).toBe(false)
    await flushAccountQueue(accountId)
    expect([sends.length, native.sendImapMessage.mock.calls.length, companionSend.mock.calls.length]).toEqual([0, 0, 0])
  })

  it('tells a reply sent once from one sent both ways', async () => {
    const sends = online(lost)
    queue('ms', { inReplyTo: '<a@example.org>' })
    await flushAccountQueue('ms')
    expect(sends).toEqual(['/messages/x/send'])
  })

  it('is not taken for lost when the desktop can recognise a repeat', async () => {
    companionSend.mockRejectedValue(new Error('EveryBox Desktop took the request but did not confirm it in time.'))
    const id = queue('c')
    await flushAccountQueue('c')
    expect(rows()).toEqual([{ id, status: 'pending', attempts: 1 }])
    expect(companionSend.mock.calls[0][1].requestId).toBe(id)
  })
})

describe('two checks at once', () => {
  it('do not send one message twice when the first is slow', async () => {
    let finish = (): void => undefined
    native.sendImapMessage.mockImplementation(() => new Promise((resolve) => (finish = () => resolve({ ok: true }))))
    queue('i')
    queue('i', { subject: 'Second' })
    const now = vi.spyOn(Date, 'now')
    const first = flushAccountQueue('i')
    await vi.waitFor(() => expect(native.sendImapMessage).toHaveBeenCalledTimes(1))
    // Given up on after two minutes, although it is still sending
    now.mockReturnValue(Date.now() + 3 * 60_000)
    const second = flushAccountQueue('i')
    await vi.waitFor(() => expect(native.sendImapMessage).toHaveBeenCalledTimes(2))
    now.mockRestore()
    const finishSecond = finish
    finishSecond()
    await second
    expect(native.sendImapMessage.mock.calls.map((c) => c[1].subject)).toEqual(['Plan', 'Second'])
    void first
  })
})

describe('files picked for a message', () => {
  it('are kept while a message needs them, and cleared a day after nothing does', () => {
    const old = (Date.now() - 2 * 86_400_000).toString(36)
    const recent = Date.now().toString(36)
    const at = (name: string) => `file:///files/outgoing/${name}`
    for (const name of [`${old}-aaaaaa-a b.txt`, `${old}-bbbbbb-c.txt`, `${recent}-cccccc-d.txt`]) disk.set(at(name), 'x')
    queue('g', { attachments: [{ uri: at(`${old}-aaaaaa-a%20b.txt`), name: 'a b.txt', mimeType: 'text/plain', size: 1 }] })
    sweepPickedFiles(db.listQueuedFileUris())
    expect([...disk.keys()]).toEqual([at(`${old}-aaaaaa-a b.txt`), at(`${recent}-cccccc-d.txt`)])
  })
})

describe('the reason a message did not go out', () => {
  it.each([
    ["Call was rejected.\n→ Caused by: jakarta.mail.AuthenticationFailedException: 535 5.7.8 bad", /sign-in/],
    ["File 'file:///a' isn't readable.", /no longer on this device/],
    ['Call was rejected.\n→ Caused by: java.lang.Exception: 550 5.1.1 user does not exist', /^550 5\.1\.1 user does not exist$/],
    ['Graph API 403: {"error":{}}', /^Microsoft did not accept the message \(error 403\)\.$/]
  ])('is plain for %j', (error, reason) => {
    expect(sendFailureReason(error)).toMatch(reason)
  })
})
