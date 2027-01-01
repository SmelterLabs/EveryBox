import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pairAsPhone } from './pairing-helper'
import { CompanionBridge } from '../src/main/companion/bridge'
import { openCompanionReply, sealCompanionRequest } from '../packages/shared/src/companion'

// The bridge's request handling runs behind a throwaway loopback server, so no fixed port is opened.
type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
type Reply = { status: number; json: Record<string, unknown> }

interface TestFolder {
  id: string
  accountId: string
  remoteId: string
  name: string
  path: string
  role: string
  parentPath?: string | null
  isHidden?: boolean
  unreadCount: number
  totalCount: number
}

interface TestMessage {
  id: string
  remoteId: string
  messageIdHeader: string
  from: { name: string; email: string }
  to: Array<{ name?: string; email: string }>
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  date: number
  isRead: boolean
  isStarred: boolean
  isSent: boolean
  folderRole: string
  folderName?: string
  labels: string[]
  attachments: never[]
}

interface TestThread {
  id: string
  accountId: string
  subject: string
  snippet: string
  folderRole: string
  folderName?: string
  labels: string[]
  isRead: boolean
  isStarred: boolean
  messageCount: number
  lastMessageAt: number
  hasAttachments: boolean
  category: string
  latestFrom: { name: string; email: string }
  messages: TestMessage[]
}

function message(id: string, folderRole: string, folderName?: string, isSent = false): TestMessage {
  return {
    id,
    remoteId: `r-${id}`,
    messageIdHeader: `<${id}@example.com>`,
    from: { name: 'Pat', email: 'pat@example.com' },
    to: [],
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: `Body of ${id}`,
    bodyHtml: `<p>Body of ${id}</p>`,
    date: 1000,
    isRead: true,
    isStarred: false,
    isSent,
    folderRole,
    folderName,
    labels: [],
    attachments: []
  }
}

function thread(id: string, accountId: string, folderRole: string, messages: TestMessage[], folderName?: string): TestThread {
  return {
    id,
    accountId,
    subject: `Subject ${id}`,
    snippet: 'Snippet',
    folderRole,
    folderName,
    labels: [],
    isRead: true,
    isStarred: false,
    messageCount: messages.length,
    lastMessageAt: 1000,
    hasAttachments: false,
    category: 'people',
    latestFrom: { name: 'Pat', email: 'pat@example.com' },
    messages
  }
}

let accounts: Array<{ id: string; provider: string; name: string; email: string; isEnabled: boolean; isDemo?: boolean }>
let folders: TestFolder[]
let threads: Record<string, TestThread>
let server: Server
let bridge: CompanionBridge
let kvStore: Map<string, string>
let moved: Array<{ ids: string[]; role: string; name?: string }>
let remoteCalls: unknown[][]
let folderCalls: Array<{ op: string; input: unknown }>
let crossMoves: Array<{ ids: string[]; target: string; role: string; name?: string }>
let crossMoveImpl: () => Promise<{ ok: boolean; movedThreads: number; movedMessages: number; error?: string }>
let childCount: number

beforeEach(async () => {
  accounts = [
    { id: 'acc-1', provider: 'imap', name: 'Work', email: 'work@example.com', isEnabled: true },
    { id: 'acc-2', provider: 'gmail', name: 'Home', email: 'home@example.com', isEnabled: true },
    { id: 'acc-off', provider: 'imap', name: 'Old', email: 'old@example.com', isEnabled: false }
  ]
  folders = [
    { id: 'acc-1|INBOX', accountId: 'acc-1', remoteId: 'INBOX', name: 'INBOX', path: 'INBOX', role: 'inbox', unreadCount: 1, totalCount: 2 },
    { id: 'acc-1|Receipts', accountId: 'acc-1', remoteId: 'Receipts', name: 'Receipts', path: 'Receipts', role: 'custom', unreadCount: 0, totalCount: 1 },
    { id: 'acc-1|Secret', accountId: 'acc-1', remoteId: 'Secret', name: 'Secret', path: 'Secret', role: 'custom', isHidden: true, unreadCount: 0, totalCount: 0 },
    { id: 'acc-2|Travel', accountId: 'acc-2', remoteId: 'Label_7', name: 'Travel', path: 'Travel', role: 'custom', unreadCount: 0, totalCount: 0 },
    { id: 'acc-off|Old', accountId: 'acc-off', remoteId: 'Old', name: 'Old', path: 'Old', role: 'custom', unreadCount: 0, totalCount: 0 }
  ]
  threads = {
    't-inbox': thread('t-inbox', 'acc-1', 'inbox', [message('m-1', 'inbox')]),
    't-filed': thread(
      't-filed',
      'acc-1',
      'custom',
      [message('m-2', 'custom', 'Receipts'), message('m-3', 'sent', 'Sent', true)],
      'Receipts'
    ),
    't-home': thread('t-home', 'acc-2', 'inbox', [message('m-4', 'inbox')]),
    't-off': thread('t-off', 'acc-off', 'inbox', [message('m-5', 'inbox')])
  }
  kvStore = new Map<string, string>([['companion_bridge_enabled', '1']])
  moved = []
  remoteCalls = []
  folderCalls = []
  crossMoves = []
  crossMoveImpl = async () => ({ ok: true, movedThreads: 1, movedMessages: 1 })
  childCount = 0
  const secretValues = new Map<string, string>()

  const db = {
    getRawKv: (k: string) => kvStore.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kvStore.set(k, v),
    listAccounts: () => accounts,
    runTransaction: (fn: () => unknown) => fn(),
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    getThreadDetail: (id: string) => threads[id] ?? null,
    getThreadMetadata: (id: string) => threads[id] ?? null,
    getMessageBodies: (ids: string[]) => {
      const out = new Map<string, { bodyText: string; bodyHtml: string }>()
      for (const t of Object.values(threads)) {
        for (const m of t.messages) {
          if (ids.includes(m.id)) out.set(m.id, { bodyText: m.bodyText, bodyHtml: m.bodyHtml })
        }
      }
      return out
    },
    listThreads: (opts: { accountIds?: string[]; mailbox: string; folderName?: string; limit?: number }) =>
      Object.values(threads)
        .filter((t) => !opts.accountIds || opts.accountIds.includes(t.accountId))
        .filter((t) => (opts.folderName ? t.folderName === opts.folderName : t.folderRole === opts.mailbox))
        .slice(0, opts.limit ?? 1000),
    listFolders: (accountIds?: string[]) => folders.filter((f) => !accountIds || accountIds.includes(f.accountId)),
    getFolderById: (id: string) => folders.find((f) => f.id === id) ?? null,
    getFolderByName: (accountId: string, name: string) =>
      folders.find((f) => f.accountId === accountId && f.name.toLowerCase() === name.toLowerCase()) ?? null,
    listCalendarEvents: () => [],
    moveThreads: (ids: string[], role: string, name?: string) => void moved.push({ ids, role, name })
  }
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = {
    syncThreadMutationToRemote: async (...args: unknown[]) => void remoteCalls.push(args),
    createFolder: async (input: { accountId: string; name: string; parentPath?: string }) => {
      folderCalls.push({ op: 'create', input })
      if (input.name === 'Taken') return { ok: false, error: 'A folder with that name already exists.' }
      const full = input.parentPath ? `${input.parentPath}/${input.name}` : input.name
      return {
        ok: true,
        folder: { id: `${input.accountId}|${full}`, accountId: input.accountId, remoteId: full, name: full, path: full, role: 'custom', parentPath: input.parentPath ?? null, unreadCount: 0, totalCount: 0 }
      }
    },
    renameFolder: async (input: { folderId: string; newName: string }) => {
      folderCalls.push({ op: 'rename', input })
      const f = folders.find((x) => x.id === input.folderId)!
      return { ok: true, folder: { ...f, id: `${f.accountId}|${input.newName}`, name: input.newName, path: input.newName } }
    },
    getFolderDeletePreview: (folderId: string) => {
      const f = folders.find((x) => x.id === folderId)
      return f
        ? { folderId, folderName: f.name, provider: 'imap', messageCount: 3, childCount, affectedRuleNames: [], defaultStrategy: 'move-messages' }
        : null
    },
    deleteFolder: async (input: unknown) => {
      folderCalls.push({ op: 'delete', input })
      return { ok: true }
    },
    moveThreadsToAccount: async (ids: string[], target: string, role: string, name?: string) => {
      crossMoves.push({ ids, target, role, name })
      return crossMoveImpl()
    }
  }
  bridge = new CompanionBridge(db as never, secrets as never, syncManager as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())))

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

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))
type Device = { secret: string; deviceId?: string }

// Acts as the phone: seals the request, opens the sealed reply
async function call(device: Device, path: string, body: Record<string, unknown> = {}): Promise<Reply> {
  const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), random)
  const res = await post(envelope)
  const reply = openCompanionReply(device.secret, envelope.n, res.json)
  return reply ? { status: reply.status, json: reply.body } : res
}

async function pair(): Promise<Device> {
  const secret = new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
  const res = await pairAsPhone(bridge, call, secret, { phoneId: 'phone-1' })
  return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('folder list', () => {
  it('lists the folders of a shared account and leaves hidden ones on the desktop', async () => {
    const device = await pair()
    const res = await call(device, '/folders', { accountId: 'acc-1' })
    expect(res.status).toBe(200)
    const listed = res.json.folders as Array<{ id: string; name: string; role: string; accountId: string }>
    expect(listed.map((f) => f.name)).toEqual(['INBOX', 'Receipts'])
    expect(listed.find((f) => f.name === 'Receipts')).toMatchObject({ id: 'acc-1|Receipts', role: 'custom', accountId: 'acc-1' })
  })

  it('refuses the folders of an account the phone was not shown', async () => {
    const device = await pair()
    expect((await call(device, '/folders', { accountId: 'acc-off' })).status).toBe(400)
    expect((await call(device, '/folders', {})).status).toBe(400)
  })

  it('sends the folder list with changed mail and makes a folder change count as a change', async () => {
    const device = await pair()
    const first = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect((first.json.folders as Array<{ name: string }>).map((f) => f.name)).toEqual(['INBOX', 'Receipts'])

    const same = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.json.mailSyncToken
    })
    expect(same.json.unchanged).toBe(true)
    expect(same.json.folders).toBeUndefined()

    folders.push({ id: 'acc-1|New', accountId: 'acc-1', remoteId: 'New', name: 'New', path: 'New', role: 'custom', unreadCount: 0, totalCount: 0 })
    bridge.bumpMailRevision('acc-1')
    const after = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.json.mailSyncToken
    })
    expect(after.json.unchanged).toBe(false)
    expect((after.json.folders as Array<{ name: string }>).map((f) => f.name)).toContain('New')
  })
})

describe('per-message folder details', () => {
  it('says where each message of a conversation is filed', async () => {
    const device = await pair()
    const res = await call(device, '/folders/threads', { accountId: 'acc-1', folderId: 'acc-1|Receipts' })
    expect(res.status).toBe(200)
    expect(res.json.threadIds).toEqual(['t-filed'])
    expect(res.json.truncated).toBe(false)
    const [filed] = res.json.threads as Array<{
      folderRole: string
      folderName?: string
      labels: string[]
      messages: Array<{ id: string; folderRole: string; folderName?: string; labels: string[]; bodyText: string }>
    }>
    expect(filed).toMatchObject({ folderRole: 'custom', folderName: 'Receipts', labels: [] })
    expect(filed.messages.map((m) => [m.id, m.folderRole, m.folderName])).toEqual([
      ['m-2', 'custom', 'Receipts'],
      ['m-3', 'sent', 'Sent']
    ])
    expect(filed.messages[0].bodyText).toBe('Body of m-2')
  })

  it('leaves out bodies the phone already holds', async () => {
    const device = await pair()
    const res = await call(device, '/folders/threads', {
      accountId: 'acc-1',
      folderId: 'acc-1|Receipts',
      knownMessageIds: ['m-2']
    })
    const [filed] = res.json.threads as Array<{ messages: Array<{ id: string; bodyOmitted: boolean; bodyText: string }> }>
    expect(filed.messages.find((m) => m.id === 'm-2')).toMatchObject({ bodyOmitted: true, bodyText: '' })
    expect(filed.messages.find((m) => m.id === 'm-3')).toMatchObject({ bodyOmitted: false })
  })

  it('opens only custom folders of the named shared account', async () => {
    const device = await pair()
    expect((await call(device, '/folders/threads', { accountId: 'acc-1', folderId: 'acc-1|INBOX' })).status).toBe(404)
    expect((await call(device, '/folders/threads', { accountId: 'acc-1', folderId: 'acc-2|Travel' })).status).toBe(404)
    expect((await call(device, '/folders/threads', { accountId: 'acc-off', folderId: 'acc-off|Old' })).status).toBe(400)
    expect((await call(device, '/folders/threads', { accountId: 'acc-1', folderId: 'nope' })).status).toBe(404)
  })
})

describe('creating, renaming and deleting folders', () => {
  it('creates a folder, optionally inside another one', async () => {
    const device = await pair()
    const top = await call(device, '/folders/create', { accountId: 'acc-1', name: '  Invoices  ' })
    expect(top.status).toBe(200)
    expect(top.json.folder).toMatchObject({ name: 'Invoices', role: 'custom' })
    const nested = await call(device, '/folders/create', {
      accountId: 'acc-1',
      name: '2026',
      parentFolderId: 'acc-1|Receipts'
    })
    expect(nested.json.folder).toMatchObject({ name: 'Receipts/2026', parentPath: 'Receipts' })
    expect(folderCalls).toEqual([
      { op: 'create', input: { accountId: 'acc-1', name: 'Invoices', parentPath: undefined } },
      { op: 'create', input: { accountId: 'acc-1', name: '2026', parentPath: 'Receipts' } }
    ])
  })

  it('refuses a missing, overlong or multi-line name, an unknown account and a foreign parent', async () => {
    const device = await pair()
    expect((await call(device, '/folders/create', { accountId: 'acc-1', name: '   ' })).status).toBe(400)
    expect((await call(device, '/folders/create', { accountId: 'acc-1', name: 'a'.repeat(121) })).status).toBe(400)
    expect((await call(device, '/folders/create', { accountId: 'acc-1', name: 'Two\nlines' })).status).toBe(400)
    expect((await call(device, '/folders/create', { accountId: 'acc-1', name: 42 })).status).toBe(400)
    expect((await call(device, '/folders/create', { accountId: 'acc-off', name: 'X' })).status).toBe(400)
    expect(
      (await call(device, '/folders/create', { accountId: 'acc-1', name: 'X', parentFolderId: 'acc-2|Travel' })).status
    ).toBe(404)
    expect(folderCalls).toEqual([])
  })

  it('passes on the reason when the mail server refuses', async () => {
    const device = await pair()
    const res = await call(device, '/folders/create', { accountId: 'acc-1', name: 'Taken' })
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('A folder with that name already exists.')
  })

  it('renames a custom folder and never a system folder', async () => {
    const device = await pair()
    const res = await call(device, '/folders/rename', { folderId: 'acc-1|Receipts', newName: 'Bills' })
    expect(res.status).toBe(200)
    expect(res.json.folder).toMatchObject({ name: 'Bills' })
    expect((await call(device, '/folders/rename', { folderId: 'acc-1|INBOX', newName: 'Mine' })).status).toBe(404)
    expect((await call(device, '/folders/rename', { folderId: 'acc-off|Old', newName: 'Mine' })).status).toBe(404)
    expect((await call(device, '/folders/rename', { folderId: 'acc-1|Receipts', newName: '' })).status).toBe(400)
    expect(folderCalls).toEqual([{ op: 'rename', input: { folderId: 'acc-1|Receipts', newName: 'Bills' } }])
  })

  it('deletes a folder but always keeps its mail', async () => {
    const device = await pair()
    const imap = await call(device, '/folders/delete', { folderId: 'acc-1|Receipts', strategy: 'delete-messages' })
    expect(imap.status).toBe(200)
    expect(imap.json).toMatchObject({ ok: true, keptMessages: 3, messagesMovedTo: 'archive' })
    const gmail = await call(device, '/folders/delete', { folderId: 'acc-2|Travel' })
    expect(gmail.json).toMatchObject({ ok: true, messagesMovedTo: null })
    // Whatever the phone asks for, the mail is moved to Archive (or the label is taken off), never deleted
    expect(folderCalls).toEqual([
      { op: 'delete', input: { folderId: 'acc-1|Receipts', strategy: 'move-messages', moveMessagesToRole: 'archive', deleteChildren: false } },
      { op: 'delete', input: { folderId: 'acc-2|Travel', strategy: 'remove-label', deleteChildren: false } }
    ])
  })

  it('leaves a folder that holds other folders, system folders and unshared accounts alone', async () => {
    const device = await pair()
    childCount = 2
    const res = await call(device, '/folders/delete', { folderId: 'acc-1|Receipts' })
    expect(res.status).toBe(400)
    expect(String(res.json.error)).toContain('contains other folders')
    childCount = 0
    expect((await call(device, '/folders/delete', { folderId: 'acc-1|INBOX' })).status).toBe(404)
    expect((await call(device, '/folders/delete', { folderId: 'acc-off|Old' })).status).toBe(404)
    expect(folderCalls).toEqual([])
  })
})

describe('moving conversations', () => {
  it('moves a conversation into a custom folder of its own account and hands the move to the mail server', async () => {
    const device = await pair()
    const res = await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'custom', folderName: 'receipts' })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, durable: true, moved: 1, movedToAccount: 0 })
    // Filed under the folder's own spelling, not the phone's
    expect(moved).toEqual([{ ids: ['t-inbox'], role: 'custom', name: 'Receipts' }])
    await settle()
    expect(remoteCalls).toHaveLength(1)
    const [ids, action, role, snapshots, name] = remoteCalls[0] as [string[], string, string, Array<{ threadId: string; folderRole: string; messageFolders: unknown[] }>, string]
    expect([ids, action, role, name]).toEqual([['t-inbox'], 'move', 'custom', 'Receipts'])
    expect(snapshots[0]).toMatchObject({ threadId: 't-inbox', folderRole: 'inbox' })
    expect(snapshots[0].messageFolders).toHaveLength(1)
    await settle()
    expect(JSON.parse(kvStore.get('companion_mutation_outbox') || '[]')).toEqual([])
  })

  it('moves several conversations at once, each into the system folder of its own account', async () => {
    const device = await pair()
    const res = await call(device, '/move', { threadIds: ['t-inbox', 't-home', 't-inbox'], folderRole: 'archive' })
    expect(res.json).toMatchObject({ ok: true, moved: 2 })
    expect(moved).toEqual([{ ids: ['t-inbox', 't-home'], role: 'archive', name: undefined }])
    expect(crossMoves).toEqual([])
  })

  it('files mail marked as spam on the phone in Junk and blocks its sender', async () => {
    const device = await pair()
    const res = await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'junk', spam: true })
    expect(res.json).toMatchObject({ ok: true, moved: 1 })
    expect(moved).toEqual([{ ids: ['t-inbox'], role: 'junk', name: undefined }])
    await settle()
    expect(remoteCalls[0].slice(0, 3)).toEqual([['t-inbox'], 'move', 'junk'])
    expect((remoteCalls[0][3] as { report: string }[])[0].report).toBe('junk')
    const { rules } = (await call(device, '/sender-rules/list')).json as { rules: { sender: string; action: string }[] }
    // The account's own company: one colleague, not everybody
    expect(rules).toMatchObject([{ sender: 'pat@example.com', action: 'block' }])
  })

  it('takes in what the phone decided about senders and answers with the whole list', async () => {
    const device = await pair()
    const rule = (sender: string, action = 'block') => ({ sender, action, since: 5 })
    await call(device, '/sender-rules/change', { added: [rule('shop.example'), rule('old.example')], removed: [] })
    const res = await call(device, '/sender-rules/change', {
      added: [rule('shop.example', 'allow'), { sender: 'not a sender', action: 'block' }],
      removed: ['old.example', 7]
    })
    expect(res.json.rules).toEqual([rule('shop.example', 'allow')])
  })

  it('keeps a move in the outbox when the mail server could not be reached', async () => {
    const device = await pair()
    remoteCalls = []
    ;(bridge as unknown as { syncManager: { syncThreadMutationToRemote: () => Promise<void> } }).syncManager.syncThreadMutationToRemote =
      async () => {
        throw new Error('offline')
      }
    const res = await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'trash' })
    expect(res.status).toBe(200)
    await settle()
    await settle()
    const outbox = JSON.parse(kvStore.get('companion_mutation_outbox') || '[]') as Array<{ threadId: string; action: string; targetRole: string }>
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({ threadId: 't-inbox', action: 'move', targetRole: 'trash' })
  })

  it('moves a conversation into a folder of another shared account', async () => {
    const device = await pair()
    const res = await call(device, '/move', {
      threadIds: ['t-inbox'],
      folderRole: 'custom',
      folderName: 'Travel',
      targetAccountId: 'acc-2'
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, moved: 0, movedToAccount: 1 })
    expect(crossMoves).toEqual([{ ids: ['t-inbox'], target: 'acc-2', role: 'custom', name: 'Travel' }])
    // Nothing is refiled locally by the bridge itself: the cross-account move does it once the copy is safe
    expect(moved).toEqual([])
  })

  it('splits a mixed selection: its own account moves at once, the rest goes across', async () => {
    const device = await pair()
    const res = await call(device, '/move', {
      threadIds: ['t-inbox', 't-home'],
      folderRole: 'archive',
      targetAccountId: 'acc-2'
    })
    expect(res.json).toMatchObject({ ok: true, moved: 1, movedToAccount: 1 })
    expect(moved).toEqual([{ ids: ['t-home'], role: 'archive', name: undefined }])
    expect(crossMoves).toEqual([{ ids: ['t-inbox'], target: 'acc-2', role: 'archive', name: undefined }])
  })

  it('reports a failed move between accounts', async () => {
    const device = await pair()
    crossMoveImpl = async () => ({ ok: false, movedThreads: 0, movedMessages: 0, error: 'Destination is full.' })
    const res = await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'inbox', targetAccountId: 'acc-2' })
    expect(res.status).toBe(500)
    expect(res.json).toMatchObject({ ok: false, error: 'Destination is full.' })
  })

  it('never copies mail twice when the same request arrives again', async () => {
    const device = await pair()
    let release: (() => void) | undefined
    crossMoveImpl = () =>
      new Promise((resolve) => {
        release = () => resolve({ ok: true, movedThreads: 1, movedMessages: 2 })
      })
    const body = { threadIds: ['t-inbox'], folderRole: 'inbox', targetAccountId: 'acc-2' }
    const first = call(device, '/move', body)
    const second = call(device, '/move', body)
    await new Promise((resolve) => setTimeout(resolve, 60))
    release?.()
    const [a, b] = await Promise.all([first, second])
    expect(crossMoves).toHaveLength(1)
    expect(a.json).toMatchObject({ ok: true, movedToAccount: 1 })
    expect(b.json).toMatchObject({ ok: true, movedToAccount: 1 })
    // A late repeat still gets the finished move's answer instead of starting a second copy
    const third = await call(device, '/move', body)
    expect(third.json).toMatchObject({ ok: true, movedToAccount: 1 })
    expect(crossMoves).toHaveLength(1)
  })

  it('refuses unknown destinations, folders that do not exist, and Sent or Drafts', async () => {
    const device = await pair()
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'sent' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'drafts' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'elsewhere' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'custom' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'custom', folderName: 'Nope' })).status).toBe(404)
    // A custom name must be a custom folder: a system folder's own name is not accepted as one
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'custom', folderName: 'INBOX' })).status).toBe(404)
    // The folder must exist in the account the mail ends up in
    expect(
      (await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'custom', folderName: 'Receipts', targetAccountId: 'acc-2' })).status
    ).toBe(404)
    expect(moved).toEqual([])
    expect(crossMoves).toEqual([])
  })

  it('moves nothing when any conversation or the destination account is not shared with the phone', async () => {
    const device = await pair()
    expect((await call(device, '/move', { threadIds: ['t-inbox', 't-off'], folderRole: 'archive' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox', 'missing'], folderRole: 'archive' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: ['t-inbox'], folderRole: 'archive', targetAccountId: 'acc-off' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: [], folderRole: 'archive' })).status).toBe(400)
    expect((await call(device, '/move', { threadIds: 't-inbox', folderRole: 'archive' })).status).toBe(400)
    const tooMany = Array.from({ length: 101 }, (_, i) => `t-${i}`)
    expect((await call(device, '/move', { threadIds: tooMany, folderRole: 'archive' })).status).toBe(400)
    expect(moved).toEqual([])
    expect(crossMoves).toEqual([])
  })

  it('answers only a paired phone', async () => {
    const stranger: Device = { secret: randomBytes(32).toString('base64url'), deviceId: 'nobody' }
    expect((await call(stranger, '/move', { threadIds: ['t-inbox'], folderRole: 'archive' })).status).toBe(401)
    expect((await call(stranger, '/folders', { accountId: 'acc-1' })).status).toBe(401)
    expect(moved).toEqual([])
  })
})
