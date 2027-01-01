import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { GraphClient } from '../src/main/mail/microsoft-graph'
import { mutateMicrosoftMessages } from '../src/main/mail/microsoft-sync'
import { getSenderRules, markSpam, sortArrivals, undoSpam } from '../src/main/mail/spam'
import { SyncManager, type ThreadMutationSnapshot } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Message } from '../src/shared/types'

// Gmail's own calls, as far as these tests make any
const gmailCalls = vi.hoisted(() => ({ modify: (_args: unknown): void => undefined }))
vi.mock('../src/main/mail/gmail-oauth', async (original) => ({ ...(await original<object>()), getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/mail/google-apis', async (original) => ({
  ...(await original<object>()),
  createGmailClient: () => ({ users: { messages: { modify: async (args: unknown) => gmailCalls.modify(args) } } })
}))

const T0 = Date.UTC(2026, 11, 1)
const ACC = 'acc-1'

let dir: string
let db: GlassmailDB
let remote: { ids: string[]; role?: string; snapshots?: ThreadMutationSnapshot[] }[]
const sync = {
  syncThreadMutationToRemote: async (ids: string[], _action: string, role?: string, snapshots?: ThreadMutationSnapshot[]) => {
    remote.push({ ids, role, snapshots })
  }
} as unknown as Pick<SyncManager, 'syncThreadMutationToRemote'>

function account(id: string, email: string, provider: Account['provider'] = 'imap'): void {
  db.upsertAccount({
    id,
    name: id,
    email,
    provider,
    color: '#3b82f6',
    isEnabled: true,
    calendarEnabled: false,
    signatureHtml: '',
    syncStatus: 'idle'
  } as Account)
}

function mail(name: string, from: string, extra: Partial<Message> = {}): string {
  const accountId = extra.accountId ?? ACC
  const threadId = extra.threadId ?? `${accountId}|${name}`
  db.upsertMessageAndThread(
    {
      id: `${accountId}|m-${name}`,
      accountId,
      threadId,
      remoteId: `r-${name}`,
      messageIdHeader: `<${name}@mail.example>`,
      from: { name: 'Sender', email: from },
      to: [{ name: 'Me', email: 'me@work.example' }],
      cc: [],
      bcc: [],
      subject: name,
      snippet: '',
      bodyText: '',
      bodyHtml: '',
      date: T0,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: true,
      ...extra
    },
    name
  )
  return threadId
}

const folderOf = (threadId: string): string | undefined => db.getThreadMetadata(threadId)?.folderRole

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-spam-'))
  db = new GlassmailDB(dir)
  remote = []
  account(ACC, 'me@work.example')
  account('acc-2', 'me@gmail.com', 'gmail')
})

afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Spam', () => {
  it('moves the mail to Junk, and later mail from that company in every account', () => {
    const first = mail('first', 'deals@news.shop.example')
    const res = markSpam(db, [first], true, T0 + 10)
    expect(folderOf(first)).toBe('junk')
    expect(res.snapshots[0]).toMatchObject({ folderRole: 'inbox', report: 'junk' })
    expect(getSenderRules(db)).toEqual([{ sender: 'shop.example', action: 'block', since: T0 + 10 }])

    const here = mail('later', 'other@shop.example', { date: T0 + 20 })
    const there = mail('there', 'x@shop.example', { accountId: 'acc-2', date: T0 + 20 })
    const friend = mail('friend', 'pat@home.example', { date: T0 + 20 })
    expect(sortArrivals(db, sync, ACC, [here, friend])).toBe(true)
    expect(sortArrivals(db, sync, 'acc-2', [there])).toBe(true)
    expect([here, there, friend].map(folderOf)).toEqual(['junk', 'junk', 'inbox'])
    expect(remote.map((r) => [r.ids, r.role])).toEqual([
      [[here], 'junk'],
      [[there], 'junk']
    ])
    // Sorting is not the person's word, so no mail service is told it is
    expect(remote[0].snapshots?.[0].report).toBeUndefined()
  })

  it('leaves older mail of that sender, and mail the person moved back by hand', () => {
    const old = mail('old', 'a@shop.example', { date: T0 - 1000 })
    markSpam(db, [mail('first', 'a@shop.example')], true, T0 + 10)
    expect(sortArrivals(db, sync, ACC, [old])).toBe(false)
    const later = mail('later', 'a@shop.example', { date: T0 + 20 })
    sortArrivals(db, sync, ACC, [later])
    db.moveThreads([later], 'inbox')
    expect(sortArrivals(db, sync, ACC, [later])).toBe(false)
    expect(folderOf(later)).toBe('inbox')
  })

  it('does not block a company whose name a forger used', () => {
    markSpam(db, [mail('scam', 'service@bank.example', { senderVerified: false })], true, T0 + 10)
    const real = mail('real', 'service@bank.example', { date: T0 + 20 })
    const scam = mail('scam2', 'help@bank.example', { date: T0 + 20, senderVerified: false })
    sortArrivals(db, sync, ACC, [real, scam])
    expect([real, scam].map(folderOf)).toEqual(['inbox', 'junk'])
  })

  it('moves spam in the person’s own name without blocking them', () => {
    const own = mail('own', 'me@work.example', { senderVerified: false })
    expect(markSpam(db, [own], true, T0 + 10).change).toEqual({ added: [], removed: [] })
    expect(folderOf(own)).toBe('junk')
  })

  it('judges the sender of a conversation by what was received, not by the person’s reply', () => {
    const thread = mail('ask', 'a@shop.example')
    mail('reply', 'me@work.example', { threadId: thread, isSent: true, folderRole: 'sent', folderName: 'Sent', date: T0 + 5 })
    expect(markSpam(db, [thread], true, T0 + 10).change.added.map((r) => r.sender)).toEqual(['shop.example'])
  })

  it('takes only the Inbox messages of a Gmail conversation, and Undo only those back', async () => {
    const g = { accountId: 'acc-2', threadId: 'acc-2|talk' } as const
    const thread = mail('new', 'a@shop.example', g)
    mail('filed', 'a@shop.example', { ...g, folderRole: 'archive', folderName: 'Archive', date: T0 - 5000 })
    mail('mine', 'me@gmail.com', { ...g, isSent: true, folderRole: 'sent', folderName: 'Sent', date: T0 - 4000 })
    mail('junked', 'a@shop.example', { ...g, folderRole: 'junk', folderName: 'Spam', date: T0 - 7000, senderVerified: false })
    mail('binned', 'a@shop.example', { ...g, folderRole: 'trash', folderName: 'Trash', date: T0 - 6000 })
    const roles = () => Object.fromEntries(db.getThreadMetadata(thread, { includeDuplicates: true })!.messages.map((m) => [m.remoteId, m.folderRole]))
    const before = roles()
    const { change, moved, snapshots } = markSpam(db, [thread], true, T0 + 10)
    expect(snapshots[0]).toMatchObject({ byMessage: true, messageRemoteIds: ['r-new'] })
    expect(roles()).toEqual({ ...before, 'r-new': 'junk' })
    undoSpam(db, sync, moved, change, true)
    expect(remote[0].snapshots?.[0].messageRemoteIds).toEqual(['r-new'])
    expect(roles()).toEqual(before)
  })
})

describe('Not spam', () => {
  it('brings the mail back, lifts the block, and rescues later proven mail only', () => {
    const junked = mail('junked', 'a@shop.example')
    markSpam(db, [junked], true, T0 + 10)
    const res = markSpam(db, [junked], false, T0 + 20)
    expect(folderOf(junked)).toBe('inbox')
    expect(res.snapshots[0]).toMatchObject({ folderRole: 'junk', report: 'notJunk' })
    expect(getSenderRules(db)).toEqual([{ sender: 'shop.example', action: 'allow', since: T0 + 20 }])

    const inJunk = { folderRole: 'junk', folderName: 'Junk', date: T0 + 30 } as const
    const real = mail('real', 'b@shop.example', inJunk)
    const forged = mail('forged', 'b@shop.example', { ...inJunk, senderVerified: false })
    const unknown = mail('unknown', 'b@shop.example', { ...inJunk, senderVerified: undefined })
    sortArrivals(db, sync, ACC, [real, forged, unknown])
    expect([real, forged, unknown].map(folderOf)).toEqual(['inbox', 'junk', 'junk'])
  })
})

describe('Undo', () => {
  it('puts the mail and the list back, and tells the mail service', () => {
    const a = mail('a', 'a@shop.example')
    const { change, moved } = markSpam(db, [a], true, T0 + 10)
    undoSpam(db, sync, moved, change, true)
    expect(folderOf(a)).toBe('inbox')
    expect(getSenderRules(db)).toEqual([])
    expect(remote[0]).toMatchObject({ role: 'inbox', snapshots: [{ folderRole: 'junk', report: 'notJunk' }] })
  })
})

describe('a conversation in several folders', () => {
  it('gives back from Gmail’s Spam only the proven message, and nothing from Trash', () => {
    markSpam(db, [mail('x', 'a@shop.example', { folderRole: 'junk', folderName: 'Junk' })], false, T0 + 10)
    const g = { accountId: 'acc-2', threadId: 'acc-2|talk' } as const
    const thread = mail('inbox', 'a@shop.example', g)
    mail('binned', 'a@shop.example', { ...g, folderRole: 'trash', folderName: 'Trash' })
    mail('forged', 'a@shop.example', { ...g, folderRole: 'junk', folderName: 'Spam', date: T0 + 20, senderVerified: false })
    mail('real', 'a@shop.example', { ...g, folderRole: 'junk', folderName: 'Spam', date: T0 + 20 })
    sortArrivals(db, sync, 'acc-2', [thread])
    expect(remote.at(-1)).toMatchObject({ role: 'inbox', snapshots: [{ byMessage: true, folderRole: 'junk', messageRemoteIds: ['r-real'] }] })
    const roles = Object.fromEntries(db.getThreadMetadata(thread, { includeDuplicates: true })!.messages.map((m) => [m.remoteId, m.folderRole]))
    expect(roles).toEqual({ 'r-inbox': 'inbox', 'r-binned': 'trash', 'r-forged': 'junk', 'r-real': 'inbox' })
  })

  it('blocks who wrote what was moved, not somebody already in Junk', () => {
    const g = { accountId: 'acc-2', threadId: 'acc-2|talk' } as const
    const thread = mail('inbox', 'a@shop.example', g)
    mail('junked', 'b@other.example', { ...g, folderRole: 'junk', folderName: 'Spam', date: T0 + 5 })
    expect(markSpam(db, [thread], true, T0 + 10).change.added.map((r) => r.sender)).toEqual(['shop.example'])
  })

  it('does not take a message for the moved one because it has the same Message-ID', () => {
    const g = { accountId: 'acc-2', threadId: 'acc-2|talk', messageIdHeader: '<same@mail.example>' } as const
    const thread = mail('inbox', 'a@shop.example', g)
    mail('junked', 'b@other.example', { ...g, folderRole: 'junk', folderName: 'Spam', date: T0 - 5 })
    const { change, moved } = markSpam(db, [thread], true, T0 + 10)
    undoSpam(db, sync, moved, change, true)
    expect(remote.at(-1)?.snapshots?.[0].messageRemoteIds).toEqual(['r-inbox'])
  })

  it('goes on showing in the Inbox when older mail of it stays there', () => {
    markSpam(db, [mail('x', 'a@shop.example')], true, T0 + 10)
    const thread = mail('older', 'a@shop.example')
    mail('fresh', 'a@shop.example', { threadId: thread, date: T0 + 20 })
    sortArrivals(db, sync, ACC, [thread])
    expect(remote.at(-1)?.snapshots?.[0].messageRemoteIds).toEqual(['r-fresh'])
    expect(folderOf(thread)).toBe('inbox')
  })
})

describe('around a sync', () => {
  it('sorts before the new mail is shown or given to the AI', async () => {
    markSpam(db, [mail('first', 'a@shop.example')], true, T0 + 10)
    // Not the account's first sync, which shows mail while it is still coming in
    db.updateAccountSyncState(ACC, 'idle')
    const order: string[] = []
    const secrets = { get: () => null, has: () => false } as unknown as SecretStore
    let later = ''
    const manager = new SyncManager(
      db,
      secrets,
      (topics) => {
        if (topics?.includes('threads')) order.push(`shown:${folderOf(later)}`)
      },
      () => order.push(`ai:${folderOf(later)}`)
    )
    // The account has no server here: what came in before the sync broke off is kept and sorted too
    vi.spyOn(manager, 'drainRemoteMutationOutbox').mockImplementation(async () => {
      if (!later) later = mail('later', 'a@shop.example', { date: T0 + 20 })
      return undefined as never
    })
    await manager.syncAccount(ACC)
    manager.stop()
    expect(order).toEqual(['shown:junk', 'ai:junk'])
  })

  it('forgets an account’s sorted mail with the account', () => {
    markSpam(db, [mail('first', 'a@shop.example')], true, T0 + 10)
    sortArrivals(db, sync, ACC, [mail('later', 'a@shop.example', { date: T0 + 20 })])
    expect(db.getRawKv(`sender_judged:${ACC}`)).toContain('later@mail.example')
    db.deleteAccount(ACC)
    expect(db.getRawKv(`sender_judged:${ACC}`)).toBeNull()
  })
})

describe('moves that wait for the server', () => {
  const waiting = (): unknown[] =>
    (db.db.prepare('SELECT target_role, snapshot_json FROM remote_mutation_outbox ORDER BY created_at, rowid').all() as { target_role: string; snapshot_json: string }[]).map(
      (r) => [r.target_role, (JSON.parse(r.snapshot_json) as ThreadMutationSnapshot).messageFolders?.map((m) => `${m.remoteId} from ${m.folderRole}`)]
    )
  const queue = (thread: string, role: 'junk' | 'inbox', snapshots: ThreadMutationSnapshot[]): void => {
    db.enqueueRemoteMutation({ accountId: ACC, threadId: thread, action: 'move', targetRole: role, snapshotJson: JSON.stringify(snapshots[0]) })
  }

  it('stand beside each other when they are about different messages', () => {
    markSpam(db, [mail('x', 'a@shop.example')], true, T0 + 10)
    const thread = mail('older', 'a@shop.example')
    mail('fresh', 'a@shop.example', { threadId: thread, date: T0 + 20 })
    sortArrivals(db, sync, ACC, [thread])
    queue(thread, 'junk', remote.at(-1)!.snapshots!)
    queue(thread, 'junk', markSpam(db, [thread], true, T0 + 30).snapshots)
    expect(waiting()).toEqual([
      ['junk', ['r-fresh from inbox']],
      ['junk', ['r-older from inbox']]
    ])
    // Not spam takes both back before the server heard of either
    queue(thread, 'inbox', markSpam(db, [thread], false, T0 + 40).snapshots)
    expect(waiting()).toEqual([])
  })

  it('still move what the server has in Junk when the rest never left the Inbox', () => {
    const thread = mail('a', 'a@shop.example')
    mail('b', 'a@shop.example', { threadId: thread, folderRole: 'junk', folderName: 'Junk' })
    queue(thread, 'junk', markSpam(db, [thread], true, T0 + 10).snapshots)
    queue(thread, 'inbox', markSpam(db, [thread], false, T0 + 20).snapshots)
    expect(waiting()).toEqual([['inbox', ['r-b from junk']]])
  })
})

describe('what Gmail is told', () => {
  it('names the messages, never the whole conversation', async () => {
    const calls: unknown[] = []
    gmailCalls.modify = (args) => void calls.push(args)
    const secrets = { get: () => null, has: () => false } as unknown as SecretStore
    const manager = new SyncManager(db, secrets, () => undefined)
    const thread = mail('new', 'a@shop.example', { accountId: 'acc-2', threadId: 'acc-2|talk' })
    const send = async (spam: boolean): Promise<void> => {
      const { threadIds, snapshots } = markSpam(db, [thread], spam)
      await manager.syncThreadMutationToRemote(threadIds, 'move', spam ? 'junk' : 'inbox', snapshots)
    }
    await send(true)
    await send(false)
    manager.stop()
    expect(calls).toEqual([
      { userId: 'me', id: 'r-new', requestBody: { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] } },
      { userId: 'me', id: 'r-new', requestBody: { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM'] } }
    ])
  })
})

describe('the report to Microsoft', () => {
  const run = async (fails: boolean): Promise<string[]> => {
    const calls: string[] = []
    account('acc-ms', 'me@outlook.example', 'microsoft')
    db.upsertFolder({
      id: 'acc-ms|junk',
      accountId: 'acc-ms',
      remoteId: 'junk-id',
      name: 'Junk',
      path: 'Junk',
      role: 'junk',
      unreadCount: 0,
      totalCount: 0
    } as never)
    const graph = {
      json: async (path: string, req?: { body?: { requests?: { id: string; url: string; body: unknown }[] } }) => {
        if (path !== '/$batch') {
          calls.push(path)
          return {}
        }
        if (fails) throw new Error('no such function')
        calls.push(...req!.body!.requests!.map((r) => `${r.url} ${JSON.stringify(r.body)}`))
        return { responses: req!.body!.requests!.map((r) => ({ id: r.id, status: 200 })) }
      }
    } as unknown as GraphClient
    const outcomes = await mutateMicrosoftMessages(db.getAccount('acc-ms')!, graph, db, {
      remoteIds: ['m1'],
      action: 'move',
      targetRole: 'junk',
      report: 'junk'
    })
    expect(outcomes.get('m1')).toEqual({ ok: true })
    return calls
  }

  it('goes out before the move', async () => {
    const calls = await run(false)
    expect(calls[0]).toContain('/me/messages/m1/reportMessage {"IsMessageMoveRequested":false,"ReportAction":"junk"}')
    expect(calls.at(-1)).toBe('/me/messages/m1/move')
  })

  it('does not hold up the move when it fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await run(true)).toEqual(['/me/messages/m1/move'])
    warn.mockRestore()
  })
})
