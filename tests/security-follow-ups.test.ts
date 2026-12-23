import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The phone's secret store, random source and SQLite, standing in for the native modules
const phoneSecrets = vi.hoisted(() => new Map<string, string>())
const phonePosts = vi.hoisted(() => [] as string[])
const phoneRows = vi.hoisted(() => [] as { sql: string; params: unknown[] }[])
const imapCalls = vi.hoisted(() => [] as number[][])
vi.mock('expo-crypto', async () => {
  const { randomBytes } = await import('crypto')
  return { getRandomBytes: (n: number) => new Uint8Array(randomBytes(n)) }
})
vi.mock('expo-sqlite', () => ({ openDatabaseSync: () => null, deleteDatabaseSync: () => undefined, defaultDatabaseDirectory: '' }))
vi.mock('../apps/mobile/src/db/encryptedOpen', () => ({
  openEncryptedDatabase: async () => ({
    execSync: () => undefined,
    getFirstSync: () => ({ user_version: 1_000 }),
    withTransactionSync: (fn: () => void) => fn(),
    runSync: (sql: string, params: unknown[]) => void phoneRows.push({ sql, params })
  })
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', async () => {
  const { nodePostJson } = await import('./support/nativePost')
  return {
    getSecret: async (k: string) => phoneSecrets.get(k) ?? null,
    setSecret: async (k: string, v: string) => void phoneSecrets.set(k, v),
    postJson: (url: string, json: string, connectMs: number, totalMs: number) => {
      phonePosts.push(json)
      return nodePostJson(url, json, connectMs, totalMs)
    }
  }
})
vi.mock('@everybox/shared', () => import('../packages/shared/src/index'))
vi.mock('expo-auth-session', () => ({ refreshAsync: async () => undefined }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
// The IMAP server: the first move gives the message a new UID, as a real MOVE does
vi.mock('../src/main/mail/imap-sync', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateImapMessages: async (_account: unknown, _secrets: unknown, opts: { uids: number[] }) => {
    imapCalls.push(opts.uids)
    return new Map(imapCalls.length === 1 ? [[opts.uids[0], 77]] : [])
  }
}))

import { CompanionBridge } from '../src/main/companion/bridge'
import { SyncManager } from '../src/main/mail/sync-manager'
import { pairWithDesktopBridge, saveCompanionToken, syncCompanionAccount } from '../apps/mobile/src/sync/companionClient'
import { openMobileDb, upsertSyncedThreadsAndMessages } from '../apps/mobile/src/db/mobileDatabase'
import { isPublicHttpsUrl } from '../apps/mobile/src/sync/calendarSync'

type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
type Router = { route(path: string, body: Record<string, unknown>): Promise<{ status: number }> }
const realFetch = globalThis.fetch
const account = { id: 'acc-1', provider: 'imap', name: 'Work', email: 'me@example.com', isEnabled: true }

// One message row whose UID the database keeps current, as the desktop store does
function makeDesktop() {
  const row = { id: 'acc-1|imap-5', remoteId: '5', messageIdHeader: '', folderRole: 'inbox', folderName: 'INBOX' }
  const kv = new Map<string, string>([['companion_bridge_enabled', '1']])
  const secretValues = new Map<string, string>()
  const outbox: Array<Record<string, unknown>> = []
  let outboxSeq = 0
  const db = {
    getRawKv: (k: string) => kv.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kv.set(k, v),
    getSettings: () => ({}),
    listAccounts: () => [account],
    getAccount: () => account,
    listThreads: () => [],
    listCalendarEvents: () => [],
    getThreadDetail: (id: string) =>
      id === 'acc-1|t' ? { id, accountId: 'acc-1', folderRole: 'inbox', folderName: 'INBOX', subject: 's', messages: [{ ...row }] } : null,
    moveThreads: () => undefined,
    updateMessageRemoteId: (id: string, uid: string) => void (id === row.id && (row.remoteId = uid)),
    enqueueRemoteMutation: (item: Record<string, unknown>) => {
      const now = Date.now()
      const rec = { id: `m-${++outboxSeq}`, status: 'pending', attempts: 0, nextRetryAt: 0, createdAt: now, updatedAt: now, ...item }
      outbox.push(rec)
      return rec
    },
    getDueRemoteMutations: (accountId: string, now = Date.now()) =>
      outbox.filter((m) => m.accountId === accountId && m.status === 'pending' && Number(m.nextRetryAt || 0) <= now),
    updateRemoteMutation: (id: string, patch: Record<string, unknown>) => {
      const rec = outbox.find((m) => m.id === id)
      if (rec) Object.assign(rec, patch)
    },
    deleteRemoteMutation: (id: string) => {
      const idx = outbox.findIndex((m) => m.id === id)
      if (idx >= 0) outbox.splice(idx, 1)
    }
  }
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const manager = new SyncManager(db as never, secrets as never, () => undefined)
  const newBridge = () => {
    const bridge = new CompanionBridge(db as never, secrets as never, manager, () => undefined)
    ;(bridge as unknown as { start(): void }).start = () => undefined
    bridge.setPairingConfirmation(async () => true)
    return bridge
  }
  return { db, manager, newBridge }
}

const servers: Server[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close())
})

async function serve(bridge: CompanionBridge): Promise<string> {
  const server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('phone sync after the desktop app restarts', () => {
  it('refuses a request recorded before the restart and accepts the next fresh one', async () => {
    const desktop = makeDesktop()
    const before = desktop.newBridge()
    const firstUrl = await serve(before)
    const secret = new URL(before.generatePairingCode().link).searchParams.get('s') ?? ''
    const paired = await pairWithDesktopBridge({ urls: [firstUrl], secret })
    await saveCompanionToken('m1', paired.credentials)

    phonePosts.length = 0
    const sync = (baseUrl: string) => syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: account.email, baseUrl, desktopAccountId: 'acc-1' })
    await sync(firstUrl)
    expect(phonePosts).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 5))

    // Same paired devices, fresh process: its memory of used nonces is empty
    const afterUrl = await serve(desktop.newBridge())
    const replay = await realFetch(`${afterUrl}/api/companion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: phonePosts[0] })
    expect(replay.status).toBe(401)
    await expect(sync(afterUrl)).resolves.toMatchObject({ messages: [] })
  })
})

describe('queued moves from the phone', () => {
  it('follow the UID an earlier queued move gave the message', async () => {
    imapCalls.length = 0
    const desktop = makeDesktop()
    const first = desktop.manager.syncThreadMutationToRemote(['acc-1|t'], 'move', 'archive')
    // Taken while the first move is still queued, so it still names the old UID
    expect((await (desktop.newBridge() as unknown as Router).route('/mutate', { threadId: 'acc-1|t', action: 'trash' })).status).toBe(200)
    await first
    await vi.waitFor(() => expect(imapCalls).toHaveLength(2))
    expect(imapCalls).toEqual([[5], [77]])
  })

  it('without the row id, a stale snapshot would name the old UID', async () => {
    imapCalls.length = 0
    const desktop = makeDesktop()
    const first = desktop.manager.syncThreadMutationToRemote(['acc-1|t'], 'move', 'archive')
    const stale = {
      threadId: 'acc-1|t',
      accountId: 'acc-1',
      folderRole: 'inbox' as const,
      messageRemoteIds: ['5'],
      messageFolders: [{ remoteId: '5', messageIdHeader: '', folderRole: 'inbox' as const, folderName: 'INBOX' }]
    }
    await Promise.all([first, desktop.manager.syncThreadMutationToRemote(['acc-1|t'], 'move', 'trash', [stale])])
    expect(imapCalls).toEqual([[5], [5]])
  })
})

describe('the phone mail store', () => {
  it('stores sender and recipient names and addresses without characters that reorder or hide text', async () => {
    await openMobileDb()
    phoneRows.length = 0
    const rlo = String.fromCharCode(0x202e)
    const zwsp = String.fromCharCode(0x200b)
    upsertSyncedThreadsAndMessages(
      [{ id: 't1', accountId: 'a1', subject: 's', snippet: '', latestFromName: `Pay${rlo}fdp.exe`, latestFromEmail: `bi${zwsp}lling@example.com`, lastMessageAt: 1, messageCount: 1, isRead: false, isStarred: false, isReplied: false, hasAttachments: false, category: 'primary', folderRole: 'inbox', trackersBlocked: 0 }] as never,
      [{ id: 'm1', threadId: 't1', accountId: 'a1', remoteUid: 1, remoteFolder: 'INBOX', messageIdHeader: '', fromName: `Pay${rlo}fdp.exe`, fromEmail: `bi${zwsp}lling@exampl\u0435.com`, toLabel: `to ${rlo}you`, subject: 's', snippet: '', bodyText: '', bodyHtml: '', attachmentsJson: '[]', sentAt: 1, isSelf: false, isRead: false, isStarred: false, isReplied: false }] as never
    )
    const [thread, message] = phoneRows.map((r) => r.params)
    expect(thread.slice(4, 6)).toEqual(['Payfdp.exe', 'billing@example.com'])
    expect(message.slice(7, 10)).toEqual(['Payfdp.exe', 'billing@xn--exampl-8of.com', 'to you'])
  })
})

describe('phone calendar feed addresses', () => {
  it('refuses an address whose host HTTP clients could read differently', () => {
    for (const url of [
      'https://calendar.example.com@x@127.0.0.1/feed.ics',
      'https://127.0.0.1\\@calendar.example.com/feed.ics',
      'https://calendar.example.com\\@127.0.0.1/feed.ics',
      'https://calendar.example.com /feed.ics'
    ]) {
      expect(isPublicHttpsUrl(url), url).toBe(false)
    }
    expect(isPublicHttpsUrl('https://calendar.example.com/feed.ics?who=a@example.com')).toBe(true)
  })
})
