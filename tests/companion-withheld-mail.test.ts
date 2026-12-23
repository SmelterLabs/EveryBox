import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { CompanionBridge } from '../src/main/companion/bridge'
import { runAutopilotPass } from '../src/main/ai/autopilot'
import type { Account, Folder, Message, ThreadSummary } from '../src/shared/types'

type Reply = { status: number; body: Record<string, unknown> }

let dir: string
let db: GlassmailDB
let bridge: CompanionBridge
let withheldByAssistant: ((t: ThreadSummary) => boolean) | undefined

const route = (path: string, body: Record<string, unknown> = {}): Promise<Reply> =>
  (bridge as unknown as { route(p: string, b: unknown): Promise<Reply> }).route(path, body)

function account(id: string, provider: Account['provider'], isEnabled = true): Account {
  return {
    id,
    provider,
    name: id,
    email: `${id}@example.com`,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account
}

function folder(accountId: string, name: string, isHidden: boolean): void {
  const f = { id: `${accountId}|${name}`, accountId, remoteId: name, name, path: name, role: 'custom', unreadCount: 0, totalCount: 0 }
  db.upsertFolder(f as Folder)
  if (isHidden) db.updateFolderPrefs(f.id, { isHidden: true })
}

let clock = 0
function store(threadId: string, id: string, m: Partial<Message> & { accountId?: string } = {}): string {
  const accountId = m.accountId ?? 'imap'
  db.upsertMessageAndThread(
    {
      id: `${accountId}|${id}`,
      accountId,
      threadId: `${accountId}|${threadId}`,
      remoteId: id,
      messageIdHeader: `<${id}@mail.example>`,
      from: { name: 'Pat', email: 'pat@partner.example' },
      to: [],
      cc: [],
      bcc: [],
      subject: `Subject ${threadId}`,
      snippet: `Snippet ${id}`,
      bodyText: `secretword body ${id}`,
      bodyHtml: '',
      date: Date.now() - 3600_000 + ++clock,
      isRead: true,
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
      ...m
    } as Message,
    threadId
  )
  return `${accountId}|${threadId}`
}

const filedIn = (name: string) => ({ folderRole: 'custom' as const, folderName: name })
const reply = { isSent: true, folderRole: 'sent' as const, folderName: 'Sent' }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-withheld-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account('imap', 'imap'))
  db.upsertAccount(account('gm', 'gmail'))
  db.upsertAccount(account('paused', 'imap', false))
  db.setRawKv('companion_bridge_enabled', '1')
  folder('imap', 'Medical', true)
  folder('imap', 'Receipts', false)
  folder('gm', 'Legal', true)
  const secrets = { get: () => undefined, set: () => undefined, delete: () => undefined }
  const syncManager = { syncThreadMutationToRemote: async () => undefined }
  bridge = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined)
  withheldByAssistant = undefined
  bridge.setAssistantAccess({
    ask: async (_q, _ids, _about, _history, phone) => {
      withheldByAssistant = phone.isWithheld
      return { ok: true } as never
    },
    compileRule: async () => ({ rule: null, usedAI: false }),
    ruleSaved: () => undefined
  })
})

afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const synced = async (accountId: string) =>
  ((await route('/sync', { accountId, includeCalendar: false })).body.threads as Array<{ id: string; messages: Array<{ id: string }> }>)

describe('mail in a folder hidden on the desktop stays off the phone', () => {
  it('is not in a sync, though the conversation holds a reply, a draft or a hidden Gmail label', async () => {
    const hidden = store('t-med', 'm1', filedIn('Medical'))
    store('t-med', 'm2', reply)
    const open = store('t-rec', 'm3', filedIn('Receipts'))
    store('t-rec', 'm4', reply)
    const label = store('t-legal', 'm5', { accountId: 'gm', folderRole: 'archive', folderName: 'Archive', labels: ['Legal'] })
    expect((await synced('imap')).map((t) => t.id)).toEqual([open])
    expect((await synced('gm')).map((t) => t.id)).not.toContain(label)
    expect((await synced('imap')).map((t) => t.id)).not.toContain(hidden)
  })

  it('never takes anything out of the Inbox, except single messages filed in the hidden folder', async () => {
    const labelled = store('t-in', 'm1', { accountId: 'gm', labels: ['INBOX', 'Legal'] })
    expect((await synced('gm')).map((t) => t.id)).toEqual([labelled])
    store('t-mixed', 'm2', filedIn('Medical'))
    store('t-mixed', 'm3')
    expect((await synced('imap'))[0].messages.map((m) => m.id)).toEqual(['imap|m3'])
  })

  it('is not found by a search', async () => {
    store('t-legal', 'm1', { accountId: 'gm', folderRole: 'archive', folderName: 'Archive', labels: ['Legal'] })
    const other = store('t-ok', 'm2', { accountId: 'gm', folderRole: 'archive', folderName: 'Archive' })
    expect((await route('/search', { query: 'secretword' })).body.threadIds).toEqual([other])
  })

  it('cannot be read, moved, snoozed, deleted or answered by naming its id', async () => {
    const threadId = store('t-med', 'm1', filedIn('Medical'))
    const messageId = 'imap|m1'
    bridge.setFileAccess({ uploadDir: dir, resolveAttachment: async () => ({ ok: false, error: 'reached' }) })
    db.db
      .prepare("INSERT INTO attachments (id, message_id, filename, mime_type) VALUES ('a1', ?, 'a.pdf', 'application/pdf')")
      .run(messageId)
    expect((await route('/thread/inline-images', { threadId })).status).toBe(404)
    expect((await route('/attachment/fetch', { threadId, messageId, attachmentId: 'a1' })).status).toBe(404)
    expect((await route('/mutate', { threadId, action: 'archive' })).status).toBe(400)
    expect((await route('/move', { threadIds: [threadId], folderRole: 'archive' })).status).toBe(400)
    expect((await route('/snooze', { threadId, until: Date.now() + 3600_000 })).status).toBe(404)
    expect((await route('/reminders/create', { threadId, dueAt: Date.now() + 3600_000 })).status).toBe(404)
    expect(db.getThreadMetadata(threadId)?.folderName).toBe('Medical')
  })

  it('its folder cannot be opened, renamed, deleted, nested in or moved into', async () => {
    const threadId = store('t-in', 'm1')
    const folderId = 'imap|Medical'
    expect((await route('/folders/threads', { accountId: 'imap', folderId })).status).toBe(404)
    expect((await route('/folders/rename', { folderId, newName: 'x' })).status).toBe(404)
    expect((await route('/folders/delete', { folderId })).status).toBe(404)
    expect((await route('/folders/create', { accountId: 'imap', name: 'x', parentFolderId: folderId })).status).toBe(404)
    expect((await route('/move', { threadIds: [threadId], folderRole: 'custom', folderName: 'Medical' })).status).toBe(404)
  })

  it('gives no snoozed ids, reminders or mailing-list senders away', async () => {
    const list = { unsubscribeUrl: 'https://list.example/u' }
    const threadId = store('t-med', 'm1', { ...filedIn('Medical'), ...list })
    db.snoozeThreads([threadId], Date.now() + 3600_000)
    db.createReminder('r1', { accountId: 'imap', threadId, title: 'Follow up: Subject', dueAt: Date.now() + 1 })
    const state = await route('/workflow/state')
    expect(state.body).toMatchObject({ snoozed: [], reminders: [] })
    expect((await route('/subscriptions/list')).body.subscriptions).toEqual([])
    expect((await route('/subscriptions/unsubscribe', { accountId: 'imap', senderEmail: 'pat@partner.example' })).status).toBe(404)
  })

  it('is named to the assistant as mail to leave out', async () => {
    const hidden = store('t-med', 'm1', filedIn('Medical'))
    const open = store('t-ok', 'm2')
    await route('/assistant/ask', { question: 'What did Pat write?' })
    const isWithheld = withheldByAssistant!
    expect(isWithheld(db.getThreadMetadata(hidden)!)).toBe(true)
    expect(isWithheld(db.getThreadMetadata(open)!)).toBe(false)
  })
})

describe('accounts that are not shared with the phone', () => {
  it('keep their contacts to themselves', async () => {
    db.upsertContact('shared@example.org', 'Sam Shared', 'sent', 1, 'mail', 'imap')
    db.upsertContact('private@example.org', 'Sam Private', 'sent', 1, 'mail', 'paused')
    const found = async (query: string) =>
      ((await route('/contacts/search', { query })).body.contacts as Array<{ email: string }>).map((c) => c.email)
    expect(await found('sam')).toEqual(['shared@example.org'])
    expect(await found('')).toEqual(['shared@example.org'])
  })

  it('links contacts from before accounts were recorded, so they are still suggested', () => {
    store('t-1', 'm1')
    db.db.exec("DELETE FROM contact_accounts; DELETE FROM kv_settings WHERE key = 'migration:contact_accounts_v1'")
    db.backfillContactsFromMessages()
    expect(db.searchContacts('pat', 5, ['imap']).map((c) => c.email)).toEqual(['pat@partner.example'])
    expect(db.searchContacts('pat', 5, ['paused'])).toEqual([])
  })

  it('are left alone by Autopilot rules', async () => {
    const paused = store('t-off', 'm1', { accountId: 'paused' })
    const mine = store('t-on', 'm2')
    await route('/autopilot/save', {
      rule: { name: 'All', prompt: '', enabled: true, conditions: { fromContains: 'partner.example' }, actions: [{ type: 'markRead' }, { type: 'archive' }] }
    })
    await runAutopilotPass(db, { get: () => undefined } as never, () => undefined)
    expect(db.getThreadMetadata(mine)?.folderRole).toBe('archive')
    expect(db.getThreadMetadata(paused)?.folderRole).toBe('inbox')
  })

  it('keep a workspace made only of them out of reach', async () => {
    db.upsertWorkspace({ id: 'ws-1', name: 'Private', accountIds: ['paused'], color: '#000000' })
    expect((await route('/workspaces/save', { id: 'ws-1', name: 'Taken', accountIds: ['imap'] })).status).toBe(404)
    expect(db.listWorkspaces()[0].name).toBe('Private')
  })
})

describe('where an Unsubscribe link comes from', () => {
  const news = { from: { name: 'Shop', email: 'news@shop.example' } }
  const good = { unsubscribeUrl: 'https://shop.example/u' }
  const evil = { unsubscribeUrl: 'https://evil.example/login', unsubscribeMailto: 'mailto:evil@evil.example' }
  const link = () => db.listSubscriptions(['imap']).find((g) => g.senderEmail === 'news@shop.example')

  it('is never mail in Junk, nor unverified mail when the sender is usually verified', () => {
    store('t-1', 'm1', { ...news, ...good, senderVerified: true })
    store('t-2', 'm2', { ...news, ...evil, folderRole: 'junk', folderName: 'Junk' })
    store('t-3', 'm3', { ...news, ...evil })
    expect(link()).toMatchObject({ unsubscribeUrl: 'https://shop.example/u', unsubscribeMailto: undefined, count: 2 })
  })

  it('still works for a server that verifies nobody', () => {
    store('t-1', 'm1', { ...news, ...good })
    expect(link()?.unsubscribeUrl).toBe('https://shop.example/u')
  })

  it("is not a stranger's message that joined the conversation, and the link leaves with that message", async () => {
    const t = store('t-1', 'm1', { ...news, ...good })
    store('t-1', 'm2', { from: { name: '', email: 'x@evil.example' }, ...evil, date: Date.now() - 86_400_000 })
    expect(db.listThreads({ mailbox: 'subscriptions' })[0].unsubscribeUrl).toBe('https://shop.example/u')
    expect(link()?.unsubscribeUrl).toBe('https://shop.example/u')
    const [onPhone] = (await synced('imap')) as unknown as Array<{ listUnsubscribe?: string }>
    expect(onPhone.listUnsubscribe).toBe('<https://shop.example/u>')

    const other = store('t-9', 'm8', { from: { name: 'Bank', email: 'info@bank.example' } })
    store('t-9', 'm9', { from: { name: '', email: 'x@evil.example' }, ...evil, date: Date.now() - 86_400_000 })
    expect(db.getThreadMetadata(other)?.unsubscribeUrl).toBeUndefined()
    expect(db.getThreadMetadata(t)?.unsubscribeUrl).toBe('https://shop.example/u')
  })
})
