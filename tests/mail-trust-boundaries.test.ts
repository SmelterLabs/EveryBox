import { mkdtempSync, rmSync } from 'fs'
import { request } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Folder, Message } from '../src/shared/types'

const opened = vi.hoisted(() => ({ url: '', scope: undefined as string | undefined }))
vi.mock('electron', () => ({ shell: { openExternal: (url: string) => void (opened.url = url) } }))
const gmail = vi.hoisted(() => ({ calls: [] as string[], inserted: '' }))
vi.mock('../src/main/mail/google-apis', async (original) => ({
  ...(await original<typeof import('../src/main/mail/google-apis')>()),
  createGmailClient: () => ({
    users: {
      threads: { trash: async ({ id }: { id: string }) => void gmail.calls.push(`trash thread ${id}`) },
      messages: { trash: async ({ id }: { id: string }) => void gmail.calls.push(`trash message ${id}`) }
    }
  }),
  createOAuth2ApiClient: () => ({ userinfo: { get: async () => ({ data: { email: 'me@example.com', name: 'Me' } }) } }),
  createGoogleOAuth2Client: () => ({
    generateAuthUrl: (o: { state: string }) => `https://accounts.example/?state=${o.state}`,
    getToken: async () => ({ tokens: { access_token: 'x', scope: opened.scope } }),
    setCredentials: () => undefined,
    on: () => undefined,
    refreshAccessToken: async () => ({}),
    getAccessToken: async () => ({ token: 'x' })
  })
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { handleToolCall } = await import('../src/main/mcp/tools')
const { SyncManager } = await import('../src/main/mail/sync-manager')
const { withoutAuthResults } = await import('../src/main/mail/rfc822-builder')
const { GMAIL_AND_CALENDAR_SCOPES, runGoogleOAuthLoopback } = await import('../src/main/mail/gmail-oauth')
const { folderNamesInside } = await import('../packages/shared/src/message-folder')

let dir: string
let db: InstanceType<typeof GlassmailDB>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-trust-'))
  db = new GlassmailDB(dir)
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

const addAccount = (id: string, provider: Account['provider']) =>
  db.upsertAccount({ id, provider, name: id, email: `${id}@example.com`, color: '#888888', signatureHtml: '', isEnabled: true, syncStatus: 'idle' } as Account)
const folder = (accountId: string, path: string, role: Folder['role'], delimiter = '/', name?: string): Folder => {
  const parts = path.split(delimiter)
  return {
    id: `${accountId}|${path}`, accountId, remoteId: path, name: name ?? parts.at(-1)!, path, delimiter, role, unreadCount: 0, totalCount: 0,
    parentPath: parts.length > 1 ? parts.slice(0, -1).join(delimiter) : null
  }
}
const add = (accountId: string, id: string, over: Partial<Message> = {}) =>
  db.upsertMessageAndThread(
    {
      id: `${accountId}|${id}`, accountId, threadId: `${accountId}|${id}`, remoteId: id, from: { name: 'Pat', email: 'pat@example.org' }, to: [], cc: [], bcc: [],
      subject: `Subject ${id}`, snippet: 'text', bodyText: 'text', bodyHtml: '', date: Date.now(), isRead: true, isStarred: false, isDraft: false, isSent: false,
      folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', hasAttachments: false, attachments: [], ...over
    } as Message,
    id
  )
const share = (mcp: object) => {
  const s = db.getSettings()
  db.saveSettings({ ...s, mcp: { ...s.mcp, enabled: true, ...mcp } })
}
const listed = () => (handleToolCall(db, 'search_mail', { query: '' }) as { threads: { thread_id: string }[] }).threads.map((t) => t.thread_id).sort()

describe('what agents may not read', () => {
  it('includes folders kept inside Trash, Junk and Drafts, on every kind of account', () => {
    addAccount('imap', 'imap')
    addAccount('work', 'outlook-local')
    for (const f of [
      folder('imap', 'Trash', 'trash'), folder('imap', 'Trash/Old', 'custom'), folder('imap', 'Trash/Old/HR case', 'custom'), folder('imap', 'Projects', 'custom'),
      folder('work', '\\\\me\\Deleted Items', 'trash', '\\'), folder('work', '\\\\me\\Deleted Items\\Legal', 'custom', '\\', 'Deleted Items/Legal')
    ]) db.upsertFolder(f)
    add('imap', 'a', { folderRole: 'custom', folderName: 'HR case' })
    add('imap', 'b', { folderRole: 'custom', folderName: 'Projects' })
    add('work', 'c', { folderRole: 'custom', folderName: 'Legal' })
    share({ hiddenFolders: ['junk', 'trash', 'drafts'] })
    expect(listed()).toEqual(['imap|b'])
    expect(JSON.stringify(handleToolCall(db, 'read_thread', { thread_id: 'imap|a' }))).not.toContain('Subject a')
    share({ hiddenFolders: [] })
    expect(listed()).toEqual(['imap|a', 'imap|b', 'work|c'])
  })

  it('never hides a standard folder because a folder in Trash has its name', () => {
    addAccount('imap', 'imap')
    for (const f of [folder('imap', 'Trash', 'trash'), folder('imap', 'Trash/Inbox', 'custom')]) db.upsertFolder(f)
    add('imap', 'a')
    share({ hiddenFolders: ['trash'] })
    expect(listed()).toEqual(['imap|a'])
  })

  it('ends on folders that name each other as parent', () => {
    const loop = [{ ...folder('x', 'A', 'custom'), parentPath: 'B' }, { ...folder('x', 'B', 'custom'), parentPath: 'A' }]
    expect(folderNamesInside(loop, new Set(['trash']))).toEqual(new Set())
  })

  it('includes mail with a participant Exchange gave no address for, once a sender is hidden', () => {
    addAccount('work', 'outlook-local')
    addAccount('imap', 'imap')
    add('work', 'list', { to: [{ name: 'HR Cases', email: '' }] })
    add('work', 'dn', { from: { name: 'Sam', email: '/O=EXCHANGE/CN=SAM' } })
    add('work', 'plain')
    add('imap', 'news', { to: [{ name: 'undisclosed-recipients', email: '' }] })
    share({ hiddenFolders: [], hiddenSenders: ['hr-cases@company.example'] })
    expect(listed()).toEqual(['imap|news', 'work|plain'])
    share({ hiddenSenders: [] })
    expect(listed()).toHaveLength(4)
  })
})

describe('a rule that trashes Gmail mail', () => {
  it('names the messages it checked, while a person trashing a conversation moves all of it', async () => {
    addAccount('gm', 'gmail')
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'client' })
    const secrets = { get: () => '{"access_token":"x"}', set: () => undefined } as never
    const manager = new SyncManager(db, secrets, () => undefined)
    const snapshot = { threadId: 'gm|t', accountId: 'gm', folderRole: 'inbox' as const, messageRemoteIds: ['m1', 'm2'] }
    await manager.syncThreadMutationToRemote(['gm|t'], 'trash', 'trash', [{ ...snapshot, partial: true }])
    expect(db.listRemoteMutations({ accountIds: ['gm'], status: 'all' }).map((m) => m.lastError)).toEqual([])
    expect(gmail.calls).toEqual(['trash message m1', 'trash message m2'])
    gmail.calls.length = 0
    await manager.syncThreadMutationToRemote(['gm|t'], 'trash', 'trash', [snapshot])
    expect(gmail.calls).toEqual(['trash thread t'])
  })
})

describe('mail copied to another account', () => {
  it('carries no sender check that could pass for one of that account', () => {
    const raw = Buffer.from('Received: by x\r\nauthentication-results: mx.google.com;\r\n dmarc=pass header.from=bank.example\r\nARC-Authentication-Results: i=1; x\r\nSubject: \xe9\r\n\r\nAuthentication-Results: body', 'latin1')
    const out = withoutAuthResults(raw).toString('latin1')
    expect(out).toBe(raw.toString('latin1').replace('authentication-results: mx', 'X-Original-authentication-results: mx'))
    expect(withoutAuthResults(Buffer.from('Subject: x\n\nbody')).toString()).toBe('Subject: x\n\nbody')
  })
})

describe('Google sign-in', () => {
  const get = (port: string, path: string) =>
    new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path }, (res) => {
        res.resume()
        resolve(res.statusCode!)
      }).on('error', reject).end()
    })

  it('goes on after a request that is not its own', async () => {
    let port = ''
    const http = await import('http')
    const listen = vi.spyOn(http.Server.prototype, 'listen')
    const signIn = runGoogleOAuthLoopback('id', 'secret')
    await vi.waitFor(() => expect(opened.url).not.toBe(''))
    port = String((listen.mock.instances[0] as unknown as { address(): { port: number } }).address().port)
    for (const path of ['//', 'http://[', '/%', '/oauth2callback?state=wrong&code=1']) expect(await get(port, path)).toBeGreaterThanOrEqual(400)
    const state = new URL(opened.url).searchParams.get('state')
    expect(await get(port, `/oauth2callback?state=${state}&code=1`)).toBe(200)
    await expect(signIn).resolves.toMatchObject({ email: 'me@example.com' })
  })

  it.each([
    ['every permission', () => GMAIL_AND_CALENDAR_SCOPES, true],
    ['no calendar', () => GMAIL_AND_CALENDAR_SCOPES.filter((s) => !s.includes('calendar')), false],
    ['nothing ticked', () => GMAIL_AND_CALENDAR_SCOPES.filter((s) => s.includes('userinfo')), false]
  ])('connects only when Google granted what mail and calendar need: %s', async (_label, granted, connects) => {
    opened.url = ''
    opened.scope = ['openid', ...granted()].join(' ')
    const http = await import('http')
    const listen = vi.spyOn(http.Server.prototype, 'listen')
    listen.mockClear()
    const signIn = runGoogleOAuthLoopback('id', 'secret').then(
      () => 'connected',
      (err: Error) => err.message
    )
    await vi.waitFor(() => expect(opened.url).not.toBe(''))
    const port = String((listen.mock.instances[0] as unknown as { address(): { port: number } }).address().port)
    await get(port, `/oauth2callback?state=${new URL(opened.url).searchParams.get('state')}&code=1`)
    expect(await signIn).toMatch(connects ? /^connected$/ : /Select all/)
    opened.scope = undefined
  })
})
