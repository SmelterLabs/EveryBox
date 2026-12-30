import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const opened = vi.hoisted(() => ({ url: '' }))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {
    openExternal: async (url: string) => {
      opened.url = url
    }
  }
}))

import { CalendarManager } from '../src/main/calendar/calendar-manager'
import { syncMicrosoftCalendar } from '../src/main/calendar/microsoft-calendar'
import { GlassmailDB } from '../src/main/db/database'
import { createGraphClient, GraphError, microsoftSecretKey, runMicrosoftSignIn } from '../src/main/mail/microsoft-graph'
import { resetMicrosoftSyncRuntimeCache } from '../src/main/mail/microsoft-sync'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account } from '../src/shared/types'

interface Mail {
  id: string
  parentFolderId: string
  receivedDateTime: string
  conversationId: string
  isRead: boolean
  isDraft: boolean
  flagged: boolean
  subject: string
  html: string
  from: string
  to: string[]
  messageId: string
  files: { id: string; name: string; contentType: string; data: Buffer; isInline?: boolean; contentId?: string }[]
  headers: { name: string; value: string }[]
}
interface Box {
  id: string
  displayName: string
  parent: string | null
}

const account = {
  id: 'ms-1',
  provider: 'microsoft',
  name: 'Robin',
  email: 'robin@example.com',
  color: '#888888',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle'
} as Account

const WELL_KNOWN = ['inbox', 'sentitems', 'drafts', 'junkemail', 'deleteditems', 'archive', 'outbox']
const day = (n: number): string => new Date(Date.UTC(2026, 10, n, 12)).toISOString().replace('.000', '')

let dir: string
let db: GlassmailDB
let vault: Map<string, string>
let secrets: SecretStore
let sync: SyncManager

// A mailbox that answers like Microsoft Graph: each change gets a number, and a feed gives what changed since one
let boxes: Box[]
let mails: Map<string, Mail>
let log: { seq: number; id: string; box: string; removed: boolean }[]
let seq: number
let requests: { method: string; path: string; headers: Record<string, string>; body: any }[]
let events: any[]
let sent: Mail[]
/** Answers a request in another way than the mailbox would */
let intercept: ((method: string, path: string) => Response | Error | undefined) | undefined

const touch = (id: string, box: string, removed = false): void => {
  log.push({ seq: ++seq, id, box, removed })
}
function addMail(id: string, box: string, over: Partial<Mail> = {}): Mail {
  const mail: Mail = {
    id,
    parentFolderId: box,
    receivedDateTime: day(1),
    conversationId: `conv-${id}`,
    isRead: false,
    isDraft: false,
    flagged: false,
    subject: `Subject ${id}`,
    html: `<p>Hello from ${id}</p>`,
    from: 'pat@example.org',
    to: [account.email],
    messageId: `<${id}@example.org>`,
    files: [],
    headers: [],
    ...over
  }
  mails.set(id, mail)
  touch(id, box)
  return mail
}
const move = (id: string, to: string): void => {
  const mail = mails.get(id)!
  touch(id, mail.parentFolderId, true)
  mail.parentFolderId = to
  touch(id, to)
}

const person = (address: string): object => ({ emailAddress: { name: address.split('@')[0], address } })
const show = (m: Mail): object => ({
  id: m.id,
  parentFolderId: m.parentFolderId,
  receivedDateTime: m.receivedDateTime,
  conversationId: m.conversationId,
  isRead: m.isRead,
  isDraft: m.isDraft,
  flag: { flagStatus: m.flagged ? 'flagged' : 'notFlagged' },
  subject: m.subject,
  body: { contentType: 'html', content: m.html },
  bodyPreview: m.html.replace(/<[^>]+>/g, ''),
  from: person(m.from),
  toRecipients: m.to.map(person),
  internetMessageId: m.messageId,
  hasAttachments: m.files.some((f) => !f.isInline),
  internetMessageHeaders: m.headers
})
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
const missing = (): Response => json({ error: { code: 'ErrorItemNotFound', message: 'The object was not found.' } }, 404)

function answer(method: string, url: URL, body: any): Response {
  const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
  const q = url.searchParams
  let m: RegExpExecArray | null

  if ((m = /^\/me\/mailFolders\/([^/]+)\/messages\/delta$/.exec(path))) {
    const box = m[1]
    const since = Number(q.get('since') || 0)
    const from = q.get('from') || /ge (.*)$/.exec(q.get('$filter') || '')?.[1] || ''
    const latest = new Map(log.filter((l) => l.box === box && l.seq > since).map((l) => [l.id, l]))
    const value = [...latest.values()].flatMap((l) => {
      if (l.removed) return since ? [{ id: l.id, '@removed': { reason: 'deleted' } }] : []
      const mail = mails.get(l.id)
      return mail && mail.parentFolderId === box && mail.receivedDateTime >= from ? [show(mail)] : []
    })
    return json({ value, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/${box}/messages/delta?since=${seq}&from=${from}` })
  }
  if ((m = /^\/me\/mailFolders\/([^/]+)\/messages$/.exec(path))) {
    const list = [...mails.values()].filter((x) => x.parentFolderId === m![1]).sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime))
    const skip = Number(q.get('$skip') || 0)
    return json({ value: list.slice(skip, skip + Number(q.get('$top'))).map(show) })
  }
  if ((m = /^\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(path)) && method === 'GET') {
    return json({ value: boxes.filter((b) => b.parent === m![1]).map(showBox) })
  }
  if (path === '/me/mailFolders' || (m = /^\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(path))) {
    if (method === 'GET') return json({ value: boxes.filter((b) => !b.parent).map(showBox) })
    const box = { id: `Box-${boxes.length}`, displayName: body.displayName, parent: m?.[1] ?? null }
    boxes.push(box)
    return json(showBox(box), 201)
  }
  if ((m = /^\/me\/mailFolders\/([^/]+)(\/move)?$/.exec(path))) {
    const box = boxes.find((b) => b.id === m![1])
    if (!box) return missing()
    if (method === 'DELETE') boxes = boxes.filter((b) => b !== box && b.parent !== box.id)
    if (method === 'PATCH') box.displayName = body.displayName
    if (m[2]) box.parent = body.destinationId === 'msgfolderroot' ? null : body.destinationId
    return json(showBox(box))
  }
  if (path === '/me/messages' && method === 'GET') {
    const wanted = /internetMessageId eq '(.*)'/.exec(q.get('$filter') || '')?.[1]
    return json({ value: [...mails.values()].filter((x) => x.messageId === wanted).map(show) })
  }
  if (path === '/me/messages') {
    return json(show(addMail(`draft-${seq}`, 'drafts', written(body))), 201)
  }
  if ((m = /^\/me\/messages\/([^/]+)(?:\/(.+))?$/.exec(path))) {
    const mail = mails.get(m[1])
    if (!mail) return missing()
    const rest = m[2] || ''
    if (rest === 'move') {
      if (!boxes.some((b) => b.id === body.destinationId)) return missing()
      move(mail.id, body.destinationId)
      return json(show(mail), 201)
    }
    if (rest === 'createReply') {
      return json(show(addMail(`reply-${seq}`, 'drafts', { ...written({ subject: `RE: ${mail.subject}` }), conversationId: mail.conversationId })), 201)
    }
    if (rest === 'send') {
      sent.push({ ...mail })
      mail.isDraft = false
      mail.isRead = true
      move(mail.id, 'sentitems')
      return new Response(null, { status: 202 })
    }
    if (rest === '$value') return new Response(`Subject: ${mail.subject}\r\n\r\nraw`)
    if (rest === 'attachments' && method === 'GET') {
      return json({
        value: mail.files.map(({ data, ...f }) => ({ '@odata.type': '#microsoft.graph.fileAttachment', size: data.length, isInline: false, ...f }))
      })
    }
    if (rest === 'attachments') {
      mail.files.push({ id: `file-${++seq}`, name: body.name, contentType: body.contentType, data: Buffer.from(body.contentBytes, 'base64') })
      return json({}, 201)
    }
    if (rest.startsWith('attachments/')) {
      const [, id, value] = rest.split('/')
      if (value) return new Response(new Uint8Array(mail.files.find((f) => f.id === id)!.data))
      mail.files = mail.files.filter((f) => f.id !== id)
      return new Response(null, { status: 204 })
    }
    if (method === 'DELETE') {
      // Microsoft keeps a deleted message for a while in a folder nobody sees, and refuses to delete it again
      if (mail.parentFolderId === 'deletions') return json({ error: { code: 'ErrorCannotDeleteObject', message: 'Object cannot be deleted.' } }, 403)
      move(mail.id, 'deletions')
      return new Response(null, { status: 204 })
    }
    if (method === 'PATCH') {
      if (body.isRead !== undefined) mail.isRead = body.isRead
      if (body.flag) mail.flagged = body.flag.flagStatus === 'flagged'
      if (body.body) Object.assign(mail, written(body))
      touch(mail.id, mail.parentFolderId)
    }
    const base = show(mail)
    if (method === 'GET' && q.get('$expand')?.includes('attachments')) {
      return json({
        ...base,
        attachments: mail.files.map(({ data, ...f }) => ({
          '@odata.type': '#microsoft.graph.fileAttachment',
          size: data.length,
          isInline: false,
          ...f
        }))
      })
    }
    return json(base)
  }
  if (path === '/me/calendar') return json({ name: 'Calendar' })
  if (path === '/me/calendarView' || path === '/me/calendarView/delta') {
    return json({ value: events, '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=tok-1' })
  }
  if (path === '/me/events') {
    const made = { id: `ev-${events.length}`, iCalUId: `uid-${events.length}`, organizer: person(account.email), isOrganizer: true, ...body }
    events.push(made)
    return json(made, 201)
  }
  if ((m = /^\/me\/events\/([^/]+)(?:\/(\w+))?$/.exec(path))) {
    const ev = events.find((e) => e.id === m![1])
    if (!ev) return missing()
    if (method === 'DELETE') events = events.filter((e) => e !== ev)
    if (method === 'PATCH') Object.assign(ev, body)
    return m[2] ? new Response(null, { status: 202 }) : json(ev)
  }
  throw new Error(`The test mailbox does not know ${method} ${path}`)
}
const showBox = (b: Box): object => ({
  id: b.id,
  displayName: b.displayName,
  childFolderCount: boxes.filter((c) => c.parent === b.id).length,
  totalItemCount: [...mails.values()].filter((x) => x.parentFolderId === b.id).length,
  unreadItemCount: 0
})
const written = (body: any): Partial<Mail> => ({
  subject: body.subject,
  html: body.body?.content ?? '',
  to: (body.toRecipients || []).map((r: any) => r.emailAddress.address),
  from: account.email,
  isDraft: true,
  isRead: true,
  receivedDateTime: day(20)
})

const stored = (id: string) => db.listStoredMail(account.id).find((m) => m.remoteId === id)
const inbox = (): string[] => db.listThreads({ accountIds: [account.id], mailbox: 'inbox', limit: 500 }).map((t) => t.id).sort()
const threadOf = (id: string): string => `${account.id}|conv-${id}`
const downloads = (): string[] =>
  requests.filter((r) => r.method === 'GET' && /^\/me\/messages\/[^/]+$/.test(r.path) && r.headers.select.includes('body')).map((r) => r.path.split('/').pop()!)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-microsoft-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  vault = new Map([
    [microsoftSecretKey(account.id), JSON.stringify({ clientId: 'client', accessToken: 'token-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3600_000 })]
  ])
  secrets = {
    get: (k: string) => vault.get(k) ?? null,
    set: (k: string, v: string) => void vault.set(k, v),
    delete: (k: string) => void vault.delete(k),
    has: (k: string) => vault.has(k)
  } as unknown as SecretStore
  sync = new SyncManager(db, secrets, () => undefined)
  resetMicrosoftSyncRuntimeCache()
  boxes = WELL_KNOWN.map((id) => ({ id, displayName: { sentitems: 'Gesendete Elemente' }[id] ?? id, parent: null }))
  boxes.push({ id: 'Clients', displayName: 'Clients', parent: null }, { id: 'Acme', displayName: 'Acme', parent: 'Clients' })
  mails = new Map()
  log = []
  seq = 0
  requests = []
  events = []
  sent = []
  intercept = undefined
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    const method = init.method || 'GET'
    const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    requests.push({ method, path, headers: { ...(init.headers as Record<string, string>), select: url.searchParams.get('$select') || '' }, body })
    const other = intercept?.(method, path)
    if (other instanceof Error) throw other
    if (other) return other
    if (path === '/$batch' && method === 'POST') {
      const responses: Array<{ id: string; status: number; headers: Record<string, string>; body: unknown }> = []
      for (const sub of body.requests || []) {
        const subUrl = new URL(`https://graph.microsoft.com/v1.0${sub.url}`)
        const subMethod = sub.method || 'GET'
        const subPath = decodeURIComponent(subUrl.pathname.replace('/v1.0', ''))
        requests.push({
          method: subMethod,
          path: subPath,
          headers: { ...(sub.headers || {}), select: subUrl.searchParams.get('$select') || '' },
          body: sub.body
        })
        const subOther = intercept?.(subMethod, subPath)
        if (subOther instanceof Error) throw subOther
        const subRes = subOther ?? answer(subMethod, subUrl, sub.body)
        const text = await subRes.text()
        responses.push({
          id: sub.id,
          status: subRes.status,
          headers: Object.fromEntries(subRes.headers.entries()),
          body: text ? JSON.parse(text) : {}
        })
      }
      return json({ responses })
    }
    return answer(method, url, body)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('reading a Microsoft mailbox', () => {
  it('stores mail under the role of its folder, whatever the mailbox calls it', async () => {
    addMail('a', 'inbox')
    addMail('b', 'sentitems', { from: account.email, to: ['pat@example.org'] })
    addMail('c', 'inbox', { from: account.email })
    expect(await sync.syncAccount(account.id)).toEqual({ ok: true, synced: 3 })
    expect(stored('b')).toMatchObject({ folderRole: 'sent', folderName: 'Sent' })
    expect(db.getThreadDetail(threadOf('b'))!.messages[0].isSent).toBe(true)
    // Anyone can write the account's address into From
    expect(db.getThreadDetail(threadOf('c'))!.messages[0].isSent).toBe(false)
    const names = db.listFolders([account.id]).map((f) => f.name)
    expect(names).toEqual(expect.arrayContaining(['Inbox', 'Clients', 'Clients/Acme']))
    expect(names).not.toContain('outbox')
  })

  it('follows a message to another folder without downloading it again', async () => {
    addMail('a', 'inbox')
    addMail('b', 'inbox')
    addMail('c', 'inbox')
    await sync.syncAccount(account.id)
    requests = []
    move('a', 'archive')
    move('b', 'Clients')
    mails.get('c')!.isRead = true
    mails.get('c')!.flagged = true
    touch('c', 'inbox')
    await sync.syncAccount(account.id)
    expect(downloads()).toEqual([])
    expect(stored('a')).toMatchObject({ folderRole: 'archive' })
    expect(stored('b')).toMatchObject({ folderRole: 'custom', folderName: 'Clients' })
    expect(stored('c')).toMatchObject({ isRead: true, isStarred: true })
    expect(inbox()).toEqual([threadOf('c')])
  })

  it('shows a change made elsewhere once its own newer one no longer holds it back', async () => {
    addMail('a', 'inbox')
    await sync.syncAccount(account.id)
    db.setThreadRead([threadOf('a')], true)
    await sync.syncThreadMutationToRemote([threadOf('a')], 'read')
    mails.get('a')!.isRead = false
    touch('a', 'inbox')
    await sync.syncAccount(account.id)
    expect(stored('a')).toMatchObject({ isRead: true })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000)
    await sync.syncAccount(account.id)
    expect(stored('a')).toMatchObject({ isRead: false })
  })

  it('drops mail that was deleted elsewhere, also when the feed never said so', async () => {
    addMail('a', 'inbox')
    addMail('b', 'inbox')
    await sync.syncAccount(account.id)
    mails.delete('a')
    touch('a', 'inbox', true)
    await sync.syncAccount(account.id)
    expect(inbox()).toEqual([threadOf('b')])

    mails.delete('b')
    db.db.prepare("DELETE FROM kv_settings WHERE key LIKE 'microsoft_delta:%'").run()
    await sync.syncAccount(account.id)
    expect(inbox()).toEqual([])
  })

  it('starts over when the saved place in the feed has run out', async () => {
    addMail('a', 'inbox')
    await sync.syncAccount(account.id)
    addMail('b', 'inbox')
    let refused = 0
    intercept = (method, path) => {
      if (path !== '/me/mailFolders/inbox/messages/delta' || refused > 0) return undefined
      refused += 1
      return json({ error: { code: 'syncStateNotFound', message: 'gone' } }, 410)
    }
    expect((await sync.syncAccount(account.id)).ok).toBe(true)
    expect(inbox()).toEqual([threadOf('a'), threadOf('b')])
  })

  it('reads the rest next time when a download broke off', async () => {
    addMail('a', 'inbox', { receivedDateTime: day(2) })
    addMail('b', 'inbox')
    let broken = true
    intercept = (method, path) => (broken && path === '/me/messages/b' ? json({ error: { code: 'x' } }, 500) : undefined)
    expect((await sync.syncAccount(account.id)).ok).toBe(false)
    broken = false
    await sync.syncAccount(account.id, { ignoreGenericBackoff: true })
    expect(inbox()).toEqual([threadOf('a'), threadOf('b')])
  })

  it('keeps junk mail out of a stored conversation it names', async () => {
    addMail('a', 'archive', { conversationId: 'shared' })
    addMail('spam', 'junkemail', { conversationId: 'shared', receivedDateTime: day(5) })
    await sync.syncAccount(account.id)
    expect(db.getThreadDetail(`${account.id}|shared`)!.folderRole).toBe('archive')
  })

  it('takes the word of Microsoft on who sent a message', async () => {
    const check = (result: string) => [
      { name: 'Authentication-Results', value: `spf=${result} (x) smtp.mailfrom=example.org; dmarc=${result} action=none header.from=example.org` },
      { name: 'Received', value: 'from x by y' }
    ]
    addMail('real', 'inbox', { headers: check('pass') })
    addMail('forged', 'inbox', { headers: check('fail') })
    await sync.syncAccount(account.id)
    expect(db.getThreadDetail(threadOf('real'))!.messages[0].senderVerified).toBe(true)
    expect(db.getThreadDetail(threadOf('forged'))!.messages[0].senderVerified).toBe(false)
  })

  it('waits as long as Microsoft asks', async () => {
    addMail('a', 'inbox')
    intercept = () => new Response(JSON.stringify({ error: { code: 'ApplicationThrottled', message: 'slow' } }), { status: 429, headers: { 'Retry-After': '120' } })
    const res = await sync.syncAccount(account.id)
    expect(res).toMatchObject({ ok: false, errorKind: 'rate_limit' })
    const until = db.getAccount(account.id)!.syncBackoffUntil!
    expect(until - Date.now()).toBeGreaterThan(110_000)
    requests = []
    await sync.syncAllAccounts(true)
    expect(requests).toEqual([])
  })
})

describe('changing Microsoft mail', () => {
  it('archives a conversation and leaves the Sent copy in Sent', async () => {
    addMail('a', 'inbox', { conversationId: 'talk' })
    addMail('b', 'sentitems', { conversationId: 'talk', from: account.email })
    await sync.syncAccount(account.id)
    const thread = `${account.id}|talk`
    db.moveThreads([thread], 'archive', 'Archive')
    await sync.syncThreadMutationToRemote([thread], 'archive')
    expect(mails.get('a')!.parentFolderId).toBe('archive')
    expect(mails.get('b')!.parentFolderId).toBe('sentitems')
    await sync.syncAccount(account.id)
    expect(stored('b')).toMatchObject({ folderRole: 'sent' })
  })

  it('makes an Archive when the mailbox has none, and knows it as one', async () => {
    boxes = boxes.filter((b) => b.id !== 'archive')
    addMail('a', 'inbox')
    await sync.syncAccount(account.id)
    await sync.syncThreadMutationToRemote([threadOf('a')], 'archive')
    const made = boxes.find((b) => b.displayName === 'Archive')!
    expect(mails.get('a')!.parentFolderId).toBe(made.id)
    expect(db.listFolders([account.id]).find((f) => f.remoteId === made.id)!.role).toBe('archive')
  })

  it('deletes for good what is deleted from Junk', async () => {
    addMail('spam', 'junkemail')
    await sync.syncAccount(account.id)
    const snapshots = db.deleteMessagesInFolder([`${account.id}|junk-spam`], 'junk')
    await sync.syncThreadMutationToRemote([`${account.id}|junk-spam`], 'delete', undefined, snapshots)
    expect(mails.get('spam')!.parentFolderId).toBe('deletions')
    expect(db.listRemoteMutations({ accountIds: [account.id] })).toEqual([])
  })

  it('reports a move into a folder that is gone, and not one of a message that is gone', async () => {
    addMail('a', 'inbox')
    await sync.syncAccount(account.id)
    boxes = boxes.filter((b) => b.id !== 'Clients')
    await sync.syncThreadMutationToRemote([threadOf('a')], 'move', 'custom', undefined, 'Clients')
    expect(db.listRemoteMutations({ accountIds: [account.id] })).toMatchObject([{ status: 'failed' }])

    mails.delete('a')
    db.db.prepare('DELETE FROM remote_mutation_outbox').run()
    await sync.syncThreadMutationToRemote([threadOf('a')], 'read')
    expect(db.listRemoteMutations({ accountIds: [account.id] })).toEqual([])
  })

  it('renames, moves and deletes folders, and never deletes the mail in one', async () => {
    addMail('a', 'Acme')
    await sync.syncAccount(account.id)
    const id = (remoteId: string): string => `${account.id}|${remoteId}`
    expect((await sync.renameFolder({ folderId: id('Clients'), newName: 'Customers' })).ok).toBe(true)
    expect(db.getFolderById(id('Acme'))!.path).toBe('Customers/Acme')
    expect((await sync.moveFolder({ folderId: id('Acme'), targetParentFolderId: null })).folder!.path).toBe('Acme')
    expect(boxes.find((b) => b.id === 'Acme')!.parent).toBeNull()
    const made = await sync.createFolder({ accountId: account.id, name: 'North', parentPath: 'Acme' })
    expect(made.folder).toMatchObject({ path: 'Acme/North', parentPath: 'Acme' })
    addMail('b', made.folder!.remoteId)

    // One message refuses to move: nothing is deleted
    intercept = (method, path) => (path === '/me/messages/b/move' ? json({ error: { code: 'x', message: 'no' } }, 403) : undefined)
    expect((await sync.deleteFolder({ folderId: id('Acme') })).ok).toBe(false)
    expect(boxes.some((b) => b.id === 'Acme')).toBe(true)
    // The folder the mail should go to is gone: it stops, and nothing is deleted
    intercept = (method, path) => (path.endsWith('/move') ? missing() : undefined)
    expect((await sync.deleteFolder({ folderId: id('Acme') })).ok).toBe(false)
    expect(boxes.some((b) => b.id === 'Acme')).toBe(true)
    intercept = undefined
    expect((await sync.deleteFolder({ folderId: id('Acme') })).ok).toBe(true)
    expect(boxes.some((b) => b.id === 'Acme')).toBe(false)
    expect([mails.get('a')!.parentFolderId, mails.get('b')!.parentFolderId]).toEqual(['archive', 'archive'])
  })
})

describe('sending from a Microsoft account', () => {
  const payload = {
    accountId: account.id,
    to: ['Pat Doe <pat@example.org>'],
    subject: 'Hello',
    bodyText: 'Hi',
    bodyHtml: '<p>Hi</p>'
  }

  it('answers inside the conversation, with the files, and shows it in Sent at once', async () => {
    addMail('a', 'inbox', { files: [{ id: 'f1', name: 'plan.pdf', contentType: 'application/pdf', data: Buffer.from('PDF') }] })
    await sync.syncAccount(account.id)
    const res = await sync.sendEmail({
      ...payload,
      threadId: threadOf('a'),
      replyToMessageId: '<a@example.org>',
      attachments: [{ id: 'x', filename: 'plan.pdf', mimeType: 'application/pdf', size: 3, remoteMessageId: 'a', remoteAttachmentId: 'f1' }]
    })
    expect(res).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ conversationId: 'conv-a', to: ['pat@example.org'], subject: 'Hello' })
    expect(sent[0].files.map((f) => f.data.toString())).toEqual(['PDF'])
    await vi.waitFor(() => expect(db.getThreadDetail(threadOf('a'))!.messages).toHaveLength(2))
    expect(db.getThreadDetail(threadOf('a'))!.messages.find((m) => m.folderRole === 'sent')).toMatchObject({ isSent: true, isDraft: false })
  })

  it('removes the saved draft after sending and still shows the sent message', async () => {
    addMail('mine', 'drafts', { isDraft: true, from: account.email })
    await sync.syncAccount(account.id)
    await sync.sendEmail({ ...payload, draftRemoteId: 'mine', draftThreadId: threadOf('mine') })
    expect(mails.get('mine')!.parentFolderId).toBe('deletions')
    await vi.waitFor(() => expect(db.listStoredMail(account.id).map((m) => m.folderRole)).toEqual(['sent']))
  })

  it('leaves no draft behind when Microsoft refuses a message', async () => {
    intercept = (method, path) => (path.endsWith('/send') ? json({ error: { code: 'ErrorInvalidRecipients', message: 'bad address' } }, 400) : undefined)
    const res = await sync.sendEmail(payload)
    expect(res.ok).toBe(false)
    expect(res.maybeSent).toBeUndefined()
    expect([...mails.values()].map((m) => m.parentFolderId)).toEqual(['deletions'])
  })

  it('does not call a message unsent when the connection broke after it was handed over', async () => {
    intercept = (method, path) => (path.endsWith('/send') ? new TypeError('fetch failed') : undefined)
    expect(await sync.sendEmail(payload)).toMatchObject({ ok: false, maybeSent: true })
  })
})

describe('a Microsoft calendar', () => {
  const calendar = (): CalendarManager => new CalendarManager(db, secrets)
  const from = Date.UTC(2026, 11, 1)
  const range = { startAt: from, endAt: from + 60 * 86_400_000 }
  const list = () => db.listCalendarEvents(range.startAt, range.endAt, [account.id])
  const meeting = {
    id: 'ev-a',
    // Outlook's wrapping of the id "abc-123@mail.example"
    iCalUId: `${'0'.repeat(80)}7643616C2D55696401000000${Buffer.from('abc-123@mail.example\0').toString('hex')}`,
    type: 'singleInstance',
    subject: 'Plan',
    start: { dateTime: '2026-12-10T15:00:00.0000000' },
    end: { dateTime: '2026-12-10T16:00:00.0000000' },
    organizer: person('pat@example.org'),
    attendees: [{ ...person(account.email), type: 'required', status: { response: 'none' } }],
    responseStatus: { response: 'notResponded' },
    onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/1' }
  }

  it('reads times, all-day dates, the meeting link and the id other calendars use', async () => {
    events = [
      meeting,
      { id: 'ev-b', iCalUId: 'x', subject: 'Holiday', isAllDay: true, start: { dateTime: '2026-12-25T00:00:00.0000000' }, end: { dateTime: '2026-12-26T00:00:00.0000000' } }
    ]
    await syncMicrosoftCalendar(account, createGraphClient(account.id, secrets), db, range)
    const [plan, holiday] = list()
    expect(plan).toMatchObject({ title: 'Plan', startAt: Date.UTC(2026, 11, 10, 15), remoteId: 'abc-123@mail.example', meetingUrl: meeting.onlineMeeting.joinUrl })
    expect(plan.attendees[0].status).toBe('needsAction')
    expect(new Date(holiday.startAt).getDate()).toBe(25)
    expect(holiday.endAt - holiday.startAt).toBeLessThanOrEqual(25 * 3600_000)
    expect(requests.find((r) => r.path === '/me/calendarView/delta')!.headers.Prefer).toContain('outlook.timezone="UTC"')
  })

  it('answers a meeting through Outlook', async () => {
    events = [meeting]
    await syncMicrosoftCalendar(account, createGraphClient(account.id, secrets), db, range)
    expect((await calendar().respondToEvent(list()[0].id, 'accepted')).ok).toBe(true)
    expect(requests.at(-1)).toMatchObject({ path: '/me/events/ev-a/accept', body: { sendResponse: true } })
    expect(list()[0].attendees[0].status).toBe('accepted')
    await calendar().respondToEvent(list()[0].id, 'declined')
    expect(list()).toEqual([])
  })

  it('creates, changes and deletes events, and mails guests only when asked to', async () => {
    const at = { accountId: account.id, title: 'Lunch', startAt: Date.UTC(2026, 11, 12, 18), endAt: Date.UTC(2026, 11, 12, 19), allDay: false }
    expect(await calendar().createEvent({ ...at, attendees: ['pat@example.org'] })).toMatchObject({ ok: false, error: expect.stringContaining('always emails the guests') })
    expect(events).toEqual([])
    const made = await calendar().createEvent({ ...at, attendees: ['pat@example.org'], sendUpdates: 'all' })
    expect(made.ok).toBe(true)
    const event = { ...at, eventId: made.id!, title: 'Late lunch', attendees: ['pat@example.org'], sendUpdates: 'all' as const }
    expect((await calendar().updateEvent(event)).ok).toBe(true)
    // The guest list and the text are not written again when they did not change
    expect(Object.keys(requests.at(-1)!.body)).not.toEqual(expect.arrayContaining(['attendees']))
    expect(Object.keys(requests.at(-1)!.body)).not.toEqual(expect.arrayContaining(['body']))
    expect(list()[0].title).toBe('Late lunch')
    expect((await calendar().deleteEvent(made.id!)).ok).toBe(true)
    expect([events, list()]).toEqual([[], []])
  })
})

describe('the Microsoft sign-in', () => {
  const tokens = () => JSON.parse(vault.get(microsoftSecretKey(account.id))!)

  it('is never sent to another host, and always asks for ids that survive a move', async () => {
    const graph = createGraphClient(account.id, secrets)
    await expect(async () => graph.json('https://graph.microsoft.com.evil.example/v1.0/me')).rejects.toThrow('Refused')
    await expect(async () => graph.json('http://graph.microsoft.com/v1.0/me')).rejects.toThrow('Refused')
    expect(requests).toEqual([])
    await graph.json('/me/calendar')
    expect(requests[0].headers).toMatchObject({ Authorization: 'Bearer token-1', Prefer: 'IdType="ImmutableId"' })
  })

  it('is renewed once for all callers, and keeps the newest refresh token', async () => {
    vault.set(microsoftSecretKey(account.id), JSON.stringify({ ...tokens(), expiresAt: 0 }))
    let renewals = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('https://login.microsoftonline.com/')) return json({ auth: (init.headers as Record<string, string>).Authorization })
      renewals += 1
      expect(String(init.body)).toContain('refresh_token=refresh-1')
      return json({ access_token: 'token-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })
    const graph = createGraphClient(account.id, secrets)
    const answers = await Promise.all([1, 2, 3].map(() => graph.json<{ auth: string }>('/me/calendar')))
    expect(answers.map((a) => a.auth)).toEqual(Array(3).fill('Bearer token-2'))
    expect(renewals).toBe(1)
    expect(tokens().refreshToken).toBe('refresh-2')
  })

  it('asks the person to connect again when it was withdrawn', async () => {
    vault.set(microsoftSecretKey(account.id), JSON.stringify({ ...tokens(), expiresAt: 0 }))
    vi.stubGlobal('fetch', async () => json({ error: 'invalid_grant', error_description: 'AADSTS50173: expired' }, 400))
    expect(await sync.syncAccount(account.id)).toMatchObject({ ok: false, errorKind: 'auth' })
  })

  it('finishes only for the request it started', async () => {
    const realFetch = globalThis.fetch
    vi.unstubAllGlobals()
    const local = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.startsWith('http://127.0.0.1')) return local(url, init)
      if (url.includes('/token')) {
        expect(new URLSearchParams(String(init.body)).get('code_verifier')).toBeTruthy()
        return json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })
      }
      return json({ displayName: 'Robin Roe', userPrincipalName: 'Robin@Example.com' })
    })
    opened.url = ''
    const result = runMicrosoftSignIn('client-id')
    await vi.waitFor(() => expect(opened.url).not.toBe(''))
    const page = new URL(opened.url)
    expect(page.origin + page.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
    expect(page.searchParams.get('code_challenge_method')).toBe('S256')
    const back = page.searchParams.get('redirect_uri')!.replace('localhost', '127.0.0.1')
    expect((await fetch(`${back}/?code=stolen&state=wrong`)).status).toBe(400)
    expect((await fetch(`${back}/?code=good&state=${page.searchParams.get('state')}`)).status).toBe(200)
    expect(await result).toMatchObject({ email: 'robin@example.com', name: 'Robin Roe', tokens: { refreshToken: 'r', clientId: 'client-id' } })
    vi.stubGlobal('fetch', realFetch)
  })

  it('leaves with the account', async () => {
    addMail('a', 'inbox')
    await sync.syncAccount(account.id)
    db.deleteAccount(account.id)
    expect(db.db.prepare("SELECT count(*) AS n FROM kv_settings WHERE key LIKE 'microsoft_delta:%'").get()).toEqual({ n: 0 })
    expect(new GraphError('x', 404, 'y').status).toBe(404)
  })
})
