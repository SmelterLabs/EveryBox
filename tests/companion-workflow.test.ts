import { pairAsPhone } from './pairing-helper'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import {
  COMPANION_MAX_AHEAD_MS,
  CompanionBridge,
  cleanAssistantHistory,
  cleanFutureTime
} from '../src/main/companion/bridge'
import { openCompanionReply, sealCompanionRequest } from '../packages/shared/src/companion'
import type { Account, AssistantHistoryTurn, AssistantResponse, AutopilotRule, Reminder, Workspace } from '../src/shared/types'

const HOUR = 3_600_000
const DAY = 24 * HOUR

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
let db: GlassmailDB
let server: Server
let bridge: CompanionBridge
let limits: string[][] = []
let asked: Array<{ question: string; accountIds: string[]; about?: unknown; history?: AssistantHistoryTurn[] }>
let savedRuleIds: string[]

function storeMessage(opts: {
  id: string
  accountId?: string
  subject: string
  from?: { name: string; email: string }
  folderRole?: 'inbox' | 'archive' | 'trash'
  unsubscribeUrl?: string
  unsubscribeMailto?: string
}): string {
  const accountId = opts.accountId ?? 'acc-work'
  const threadId = `${accountId}|thread-${opts.id}`
  db.upsertMessageAndThread(
    {
      id: `${accountId}|msg-${opts.id}`,
      accountId,
      threadId,
      remoteId: `remote-${opts.id}`,
      messageIdHeader: `<${opts.id}@mail.example>`,
      from: opts.from ?? { name: 'Jordan Lee', email: 'jordan@partner.example' },
      to: [{ name: 'Alex Morgan', email: 'alex@studio.example' }],
      cc: [],
      bcc: [],
      subject: opts.subject,
      snippet: opts.subject,
      bodyText: opts.subject,
      bodyHtml: `<p>${opts.subject}</p>`,
      date: Date.now() - DAY,
      isRead: true,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: opts.folderRole ?? 'inbox',
      folderName: opts.folderRole === 'archive' ? 'Archive' : 'Inbox',
      labels: ['INBOX'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      unsubscribeUrl: opts.unsubscribeUrl,
      unsubscribeMailto: opts.unsubscribeMailto
    },
    `remote-thread-${opts.id}`
  )
  return threadId
}

function answer(overrides: Partial<AssistantResponse> = {}): AssistantResponse {
  return {
    ok: true,
    summary: 'Two conversations need a reply.',
    counts: { needsYou: 2, worthALook: 0, updates: 0 },
    dateRange: 'Today',
    cards: [],
    followUps: ['Which is most urgent?'],
    providerLabel: 'Local model',
    ...overrides
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-bridge-workflow-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account())
  db.upsertAccount(account({ id: 'acc-home', email: 'alex@home.example' }))
  db.upsertAccount(account({ id: 'acc-off', email: 'old@studio.example', isEnabled: false }))
  db.setRawKv('companion_bridge_enabled', '1')
  asked = []
  limits = []
  savedRuleIds = []
  const secretValues = new Map<string, string>()
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = { syncThreadMutationToRemote: async () => undefined }
  bridge = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  bridge.setAssistantAccess({
    ask: async (question, accountIds, about, history, phone) => {
      limits.push(phone.accountIds)
      asked.push({ question, accountIds, about, history })
      return answer()
    },
    compileRule: async (prompt) => ({
      rule: { name: prompt.slice(0, 20), prompt, enabled: true, conditions: { fromContains: 'news' }, actions: [{ type: 'archive' }] },
      usedAI: false
    }),
    ruleSaved: (id) => void savedRuleIds.push(id)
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

const rule = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Tidy newsletters',
  prompt: 'Archive newsletters',
  enabled: true,
  conditions: { fromContains: 'news@' },
  actions: [{ type: 'archive' }],
  ...overrides
})

describe('Companion Bridge: checking what a phone sends', () => {
  it('accepts only a moment in the coming year', () => {
    const now = 1_800_000_000_000
    expect(cleanFutureTime(now + HOUR, now)).toBe(now + HOUR)
    expect(cleanFutureTime(now, now)).toBeNull()
    expect(cleanFutureTime(now - 1, now)).toBeNull()
    expect(cleanFutureTime(now + COMPANION_MAX_AHEAD_MS + 1, now)).toBeNull()
    expect(cleanFutureTime('tomorrow', now)).toBeNull()
    expect(cleanFutureTime(Number.NaN, now)).toBeNull()
  })

  it('keeps the last six turns of a conversation and trims long text', () => {
    const turns = Array.from({ length: 9 }, (_, i) => ({ question: `q${i}`, answer: 'a'.repeat(900), referencedThreadIds: ['t', 7] }))
    const clean = cleanAssistantHistory([...turns, 'junk', null])
    expect(clean).toHaveLength(6)
    expect(clean?.[0].answer).toHaveLength(600)
    expect(clean?.[0].referencedThreadIds).toEqual(['t'])
    expect(cleanAssistantHistory('nope')).toBeUndefined()
  })
})

describe('Companion Bridge: snooze', () => {
  it('snoozes a conversation, reports it, and wakes it again', async () => {
    const threadId = storeMessage({ id: 's1', subject: 'Budget' })
    const device = await pair()
    const until = Date.now() + 3 * HOUR
    const res = await call(device, '/snooze', { threadIds: [threadId], until })
    expect(res.status).toBe(200)
    expect(db.getThreadMetadata(threadId)?.snoozedUntil).toBe(until)

    const state = await call(device, '/workflow/state')
    expect(state.json.snoozed).toEqual([{ threadId, accountId: 'acc-work', until }])

    expect((await call(device, '/snooze', { threadId, until: null })).status).toBe(200)
    expect(db.getThreadMetadata(threadId)?.snoozedUntil).toBeUndefined()
    expect((await call(device, '/workflow/state')).json.snoozed).toEqual([])
  })

  it('refuses a time in the past, and mail of an account that is not shared', async () => {
    const threadId = storeMessage({ id: 's2', subject: 'Budget' })
    const hidden = storeMessage({ id: 's3', accountId: 'acc-off', subject: 'Old' })
    const device = await pair()
    expect((await call(device, '/snooze', { threadIds: [threadId], until: Date.now() - HOUR })).status).toBe(400)
    expect((await call(device, '/snooze', { threadIds: [hidden], until: Date.now() + HOUR })).status).toBe(404)
    expect(db.getThreadMetadata(hidden)?.snoozedUntil).toBeUndefined()
  })
})

describe('Companion Bridge: follow-up reminders', () => {
  it('creates a reminder about a conversation and fills in what it is about', async () => {
    const threadId = storeMessage({ id: 'r1', subject: 'Contract draft' })
    const device = await pair()
    const dueAt = Date.now() + 2 * DAY
    const res = await call(device, '/reminders/create', { threadId, dueAt, onlyIfNoReply: true })
    expect(res.status).toBe(200)
    const reminder = res.json.reminder as Reminder
    expect(reminder).toMatchObject({
      accountId: 'acc-work',
      threadId,
      threadSubject: 'Contract draft',
      threadSender: 'Jordan Lee',
      title: 'Follow up: Contract draft',
      dueAt,
      onlyIfNoReply: true
    })
    const list = await call(device, '/reminders/list')
    expect((list.json.reminders as Reminder[]).map((r) => r.id)).toEqual([reminder.id])
  })

  it('moves, completes and deletes a reminder', async () => {
    const device = await pair()
    const made = await call(device, '/reminders/create', { title: 'Call the bank', dueAt: Date.now() + HOUR })
    const id = (made.json.reminder as Reminder).id
    const later = Date.now() + DAY
    const moved = await call(device, '/reminders/snooze', { id, dueAt: later })
    expect((moved.json.reminders as Reminder[])[0].dueAt).toBe(later)
    expect((await call(device, '/reminders/snooze', { id, dueAt: 5 })).status).toBe(400)
    const done = await call(device, '/reminders/complete', { id })
    expect(done.json.reminders).toEqual([])
    expect((await call(device, '/reminders/delete', { id })).status).toBe(404)
  })

  it('hides reminders about an account that is not shared, and refuses to make one', async () => {
    const hidden = storeMessage({ id: 'r2', accountId: 'acc-off', subject: 'Old' })
    db.createReminder('rem-hidden', { accountId: 'acc-off', threadId: hidden, title: 'Hidden', dueAt: Date.now() + HOUR })
    const device = await pair()
    expect((await call(device, '/reminders/list')).json.reminders).toEqual([])
    expect((await call(device, '/reminders/complete', { id: 'rem-hidden' })).status).toBe(404)
    expect((await call(device, '/reminders/create', { threadId: hidden, dueAt: Date.now() + HOUR })).status).toBe(404)
    expect((await call(device, '/reminders/create', { dueAt: Date.now() + HOUR })).status).toBe(400)
  })
})

describe('Companion Bridge: saved workspaces', () => {
  it('lists workspaces with only the shared accounts in them', async () => {
    db.upsertWorkspace({ id: 'ws-all', name: 'Everything', accountIds: [], color: '#10b981' })
    db.upsertWorkspace({ id: 'ws-mix', name: 'Mixed', accountIds: ['acc-work', 'acc-off'], color: '#f59e0b' })
    db.upsertWorkspace({ id: 'ws-off', name: 'Old only', accountIds: ['acc-off'], color: '#ef4444' })
    const device = await pair()
    const list = (await call(device, '/workspaces/list')).json.workspaces as Workspace[]
    const byId = new Map(list.map((w) => [w.id, w]))
    expect(byId.get('ws-all')?.accountIds).toEqual([])
    expect(byId.get('ws-mix')?.accountIds).toEqual(['acc-work'])
    expect(byId.has('ws-off')).toBe(false)
  })

  it('saves a new workspace, and an edit keeps the accounts the phone cannot see', async () => {
    db.upsertWorkspace({ id: 'ws-mix', name: 'Mixed', accountIds: ['acc-work', 'acc-off'], color: '#f59e0b', shortcutIndex: 2 })
    const device = await pair()
    const made = await call(device, '/workspaces/save', { name: '  Clients  ', accountIds: ['acc-work', 'acc-home'], color: '#8b5cf6' })
    expect(made.status).toBe(200)
    const created = db.listWorkspaces().find((w) => w.id === made.json.id)
    expect(created).toMatchObject({ name: 'Clients', accountIds: ['acc-work', 'acc-home'], color: '#8b5cf6' })

    const edited = await call(device, '/workspaces/save', { id: 'ws-mix', name: 'Mixed 2', accountIds: ['acc-home'] })
    expect(edited.status).toBe(200)
    const stored = db.listWorkspaces().find((w) => w.id === 'ws-mix')
    expect(stored?.name).toBe('Mixed 2')
    expect([...(stored?.accountIds ?? [])].sort()).toEqual(['acc-home', 'acc-off'])
    expect(stored?.shortcutIndex).toBe(2)
    expect(stored?.color).toBe('#f59e0b')
  })

  it('refuses an account that is not shared, a missing name, and an unknown workspace', async () => {
    const device = await pair()
    expect((await call(device, '/workspaces/save', { name: 'X', accountIds: ['acc-off'] })).status).toBe(400)
    expect((await call(device, '/workspaces/save', { name: '  ', accountIds: ['acc-work'] })).status).toBe(400)
    expect((await call(device, '/workspaces/save', { id: 'gone', name: 'X', accountIds: [] })).status).toBe(404)
    expect((await call(device, '/workspaces/delete', { id: 'gone' })).status).toBe(404)
  })

  it('deletes a workspace', async () => {
    db.upsertWorkspace({ id: 'ws-1', name: 'One', accountIds: ['acc-work'], color: '#10b981' })
    const device = await pair()
    const res = await call(device, '/workspaces/delete', { id: 'ws-1' })
    expect(res.status).toBe(200)
    expect(db.listWorkspaces().some((w) => w.id === 'ws-1')).toBe(false)
  })
})

describe('Companion Bridge: subscriptions', () => {
  const news = { name: 'Field Notes', email: 'news@fieldnotes.example' }

  it('lists mailing-list senders of shared accounts and hands over only web links', async () => {
    storeMessage({ id: 'n1', subject: 'Issue 1', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub?u=1' })
    storeMessage({ id: 'n2', subject: 'Issue 2', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub?u=1' })
    storeMessage({ id: 'n3', subject: 'Deal', from: { name: 'Shop', email: 'deals@shop.example' }, unsubscribeUrl: 'javascript:alert(1)' })
    storeMessage({ id: 'n4', accountId: 'acc-off', subject: 'Old list', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub' })
    const device = await pair()
    const list = (await call(device, '/subscriptions/list')).json.subscriptions as Array<Record<string, unknown>>
    expect(list.map((g) => [g.accountId, g.senderEmail, g.count])).toEqual([
      ['acc-work', 'news@fieldnotes.example', 2],
      ['acc-work', 'deals@shop.example', 1]
    ])
    expect(list[0].unsubscribeUrl).toBe('https://fieldnotes.example/unsub?u=1')
    expect(list[1].unsubscribeUrl).toBeUndefined()
  })

  it('archives every Inbox conversation from a sender and leaves the rest alone', async () => {
    const a = storeMessage({ id: 'n1', subject: 'Issue 1', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub' })
    const b = storeMessage({ id: 'n2', subject: 'Issue 2', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub' })
    const kept = storeMessage({ id: 'p1', subject: 'Lunch' })
    const device = await pair()
    const res = await call(device, '/subscriptions/archive-all', { accountId: 'acc-work', senderEmail: 'News@FieldNotes.example' })
    expect(res.json).toMatchObject({ ok: true, archived: 2 })
    expect(db.getThreadMetadata(a)?.folderRole).toBe('archive')
    expect(db.getThreadMetadata(b)?.folderRole).toBe('archive')
    expect(db.getThreadMetadata(kept)?.folderRole).toBe('inbox')
  })

  it('gives the unsubscribe link, archives when asked, and says when there is none', async () => {
    const a = storeMessage({ id: 'n1', subject: 'Issue 1', from: news, unsubscribeUrl: 'https://fieldnotes.example/unsub' })
    storeMessage({ id: 'n3', subject: 'Deal', from: { name: 'Shop', email: 'deals@shop.example' }, unsubscribeUrl: 'file:///etc/hosts' })
    const device = await pair()
    const res = await call(device, '/subscriptions/unsubscribe', { accountId: 'acc-work', senderEmail: news.email, archive: true })
    expect(res.json).toMatchObject({ ok: true, archived: 1, unsubscribeUrl: 'https://fieldnotes.example/unsub' })
    expect(db.getThreadMetadata(a)?.folderRole).toBe('archive')
    expect((await call(device, '/subscriptions/unsubscribe', { accountId: 'acc-work', senderEmail: 'deals@shop.example' })).status).toBe(400)
    expect((await call(device, '/subscriptions/unsubscribe', { accountId: 'acc-off', senderEmail: news.email })).status).toBe(404)
  })
})

describe('Companion Bridge: Inbox Assistant', () => {
  it('passes a question and the earlier turns to the desktop assistant, limited to shared accounts', async () => {
    const device = await pair()
    const res = await call(device, '/assistant/ask', {
      question: '  What needs a reply?  ',
      accountIds: ['acc-home', 'acc-off', 'nope'],
      history: [{ question: 'Anything urgent?', answer: 'One item.', referencedThreadIds: ['acc-home|thread-1'] }],
      about: { subject: 'Budget', text: 'Quoted text' }
    })
    expect(res.status).toBe(200)
    expect((res.json.answer as AssistantResponse).summary).toBe('Two conversations need a reply.')
    expect(asked).toEqual([
      {
        question: 'What needs a reply?',
        accountIds: ['acc-home'],
        about: { subject: 'Budget', text: 'Quoted text' },
        history: [
          { question: 'Anything urgent?', answer: 'One item.', referencedThreadIds: ['acc-home|thread-1'], referencedEventIds: undefined }
        ]
      }
    ])
  })

  it('asks about every shared account only when the request names no list', async () => {
    const device = await pair()
    await call(device, '/assistant/ask', { question: 'Summarise today' })
    expect([...asked[0].accountIds].sort()).toEqual(['acc-home', 'acc-work'])
    expect([...limits[0]].sort()).toEqual(['acc-home', 'acc-work'])
  })

  it('never goes past the accounts a request names, whatever the question says', async () => {
    const device = await pair()
    await call(device, '/assistant/ask', { question: 'Look across all my accounts', accountIds: ['acc-home'] })
    expect(asked[0].accountIds).toEqual(['acc-home'])
    expect(limits).toEqual([['acc-home']])

    for (const accountIds of [['acc-off'], [], 'acc-home']) {
      const res = await call(device, '/assistant/ask', { question: 'Summarise today', accountIds })
      expect(res.status).toBe(400)
      expect(res.json.error).toMatch(/None of the accounts you are showing/)
    }
    expect(asked).toHaveLength(1)
  })

  it('refuses an empty question, and answers plainly when the assistant is not connected', async () => {
    const device = await pair()
    expect((await call(device, '/assistant/ask', { question: '   ' })).status).toBe(400)
    ;(bridge as unknown as { assistantAccess: unknown }).assistantAccess = null
    const res = await call(device, '/assistant/ask', { question: 'Hello' })
    expect(res.status).toBe(503)
    expect(asked).toEqual([])
  })
})

describe('Companion Bridge: Autopilot rules', () => {
  it('saves a new rule, lists it, switches it off and deletes it', async () => {
    const device = await pair()
    const made = await call(device, '/autopilot/save', { rule: rule({ runCount: 99, id: '' }) })
    expect(made.status).toBe(200)
    const saved = made.json.rule as AutopilotRule
    expect(saved).toMatchObject({ name: 'Tidy newsletters', enabled: true, runCount: 0, actions: [{ type: 'archive' }] })
    expect(savedRuleIds).toEqual([saved.id])

    const list = (await call(device, '/autopilot/list')).json.rules as AutopilotRule[]
    expect(list.map((r) => r.id)).toEqual([saved.id])

    const off = await call(device, '/autopilot/toggle', { id: saved.id, enabled: false })
    expect((off.json.rules as AutopilotRule[])[0].enabled).toBe(false)

    const gone = await call(device, '/autopilot/delete', { id: saved.id })
    expect(gone.json.rules).toEqual([])
    expect((await call(device, '/autopilot/toggle', { id: saved.id, enabled: true })).status).toBe(404)
  })

  it('an edit keeps how often the rule has run', async () => {
    db.upsertAutopilotRule({
      id: 'rule-1',
      name: 'Old name',
      prompt: '',
      enabled: true,
      conditions: { subjectContains: 'invoice' },
      actions: [{ type: 'star' }],
      runCount: 12,
      lastRunAt: 1_700_000_000_000,
      createdAt: 1_600_000_000_000,
      source: 'learned'
    })
    const device = await pair()
    const res = await call(device, '/autopilot/save', { rule: rule({ id: 'rule-1', name: 'New name', runCount: 0, createdAt: 5 }) })
    expect(res.json.rule).toMatchObject({
      id: 'rule-1',
      name: 'New name',
      runCount: 12,
      lastRunAt: 1_700_000_000_000,
      createdAt: 1_600_000_000_000,
      source: 'learned'
    })
  })

  it('refuses a rule with no condition, an unknown action, or an id that does not exist', async () => {
    const device = await pair()
    expect((await call(device, '/autopilot/save', { rule: rule({ conditions: {} }) })).status).toBe(400)
    expect((await call(device, '/autopilot/save', { rule: rule({ actions: [{ type: 'forward' }] }) })).status).toBe(400)
    expect((await call(device, '/autopilot/save', { rule: rule({ actions: [{ type: 'moveToFolder', folderName: '../x' }] }) })).status).toBe(400)
    expect((await call(device, '/autopilot/save', { rule: rule({ id: 'missing' }) })).status).toBe(404)
    expect(db.listAutopilotRules()).toEqual([])
  })

  it('turns a description into a rule to review without saving it', async () => {
    const device = await pair()
    const res = await call(device, '/autopilot/compile', { prompt: 'Archive newsletters' })
    expect(res.json).toMatchObject({ ok: true, usedAI: false, rule: { actions: [{ type: 'archive' }] } })
    expect(db.listAutopilotRules()).toEqual([])
    expect((await call(device, '/autopilot/compile', { prompt: '' })).status).toBe(400)
  })
})

describe('Companion Bridge: workflow endpoints need a paired device', () => {
  it('answers nothing useful to a caller that never paired', async () => {
    const stranger = { secret: randomBytes(32).toString('base64url'), deviceId: 'nobody' }
    for (const path of ['/workflow/state', '/workspaces/list', '/subscriptions/list', '/autopilot/list', '/assistant/ask']) {
      const res = await call(stranger, path, { question: 'Hello' })
      expect(res.status).not.toBe(200)
    }
    expect(asked).toEqual([])
  })
})
