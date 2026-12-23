import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AutopilotRule, Message, ThreadAIMeta } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {},
  BrowserWindow: class {},
  Notification: class {
    static isSupported(): boolean {
      return false
    }
  }
}))
vi.mock('../src/main/ai/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/ai/provider')>()
  return { ...actual, completeAI: vi.fn() }
})

const { AIProviderError, completeAI } = await import('../src/main/ai/provider')
const { GlassmailDB } = await import('../src/main/db/database')
const { previewAutopilotRule, resetPreDraftRetryState, runAutopilotPass } = await import('../src/main/ai/autopilot')
const { senderMatches } = await import('../src/main/ai/rules')
const model = vi.mocked(completeAI)

const secrets = { get: () => null } as never
const HOUR = 3600_000
const alice = { name: 'Alice', email: 'alice@partner.example' }

let dir: string
let db: InstanceType<typeof GlassmailDB>
let seq = 0

beforeEach(() => {
  model.mockReset()
  model.mockResolvedValue({ text: 'YES', providerLabel: 'test' })
  resetPreDraftRetryState()
  dir = mkdtempSync(join(tmpdir(), 'everybox-sender-trust-'))
  db = new GlassmailDB(dir)
  addAccount('acc', 'imap')
  // The user has written to Alice, so she is a known correspondent
  add('acc|sent', { isSent: true, isRead: true, folderRole: 'sent', folderName: 'Sent', from: { name: 'Me', email: 'acc@example.com' }, to: [alice] })
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addAccount(id: string, provider: Account['provider']): void {
  db.upsertAccount({
    id, provider, name: id, email: `${id}@example.com`, color: '#888888', signatureHtml: '', isEnabled: true,
    calendarEnabled: false, syncStatus: 'idle'
  } as Account)
}

function add(threadId: string, m: Partial<Message> = {}): Message {
  seq++
  const msg: Message = {
    id: `m${seq}`, remoteId: String(1000 + seq), messageIdHeader: `<m${seq}@example.com>`, accountId: threadId.split('|')[0], threadId,
    from: alice, to: [{ name: 'Me', email: 'acc@example.com' }], cc: [], bcc: [],
    subject: 'Contract renewal', snippet: 'here are the terms', bodyText: 'here are the terms', bodyHtml: '',
    date: Date.now() - 10 * HOUR + seq * 1000, isRead: false, isStarred: false, isDraft: false, isSent: false,
    folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', hasAttachments: false, attachments: [],
    trackersBlocked: 0, senderVerified: true,
    ...m
  }
  db.upsertMessageAndThread(msg, threadId)
  return msg
}

function addRule(conditions: AutopilotRule['conditions'], ...types: AutopilotRule['actions'][number]['type'][]): AutopilotRule {
  const rule: AutopilotRule = {
    id: `rule-${++seq}`, name: 'r', prompt: 'r', enabled: true, conditions,
    actions: types.map((type) => ({ type })), runCount: 0, lastRunAt: null, createdAt: 0
  }
  db.upsertAutopilotRule(rule)
  return rule
}

function classify(threadId: string, over: Partial<ThreadAIMeta>): void {
  db.upsertThreadAiMeta({
    threadId, classifiedMsgAt: db.getThreadDetail(threadId)!.lastMessageAt, bundle: 'fyi', urgency: 0, needsReply: false,
    replyConfidence: 0, autoDraftWorthy: false, aiReason: '', hasImplicitEvent: false, phishingRisk: 0, modelLabel: 'test', updatedAt: 0,
    ...over
  })
}

const run = () => runAutopilotPass(db, secrets, () => {})
const folder = (threadId: string) => db.getThreadDetail(threadId)?.folderRole
const forged = { senderVerified: false, subject: 'Re: Contract renewal', snippet: '50% off, unsubscribe here', bodyText: '50% off' }

describe('a message whose sender the mail server did not vouch for', () => {
  it.each<[string, AutopilotRule['conditions']]>([
    ['body text', { bodyContains: 'unsubscribe' }],
    ['a bundle', { bundle: 'promo' }],
    ['an AI question', { aiPrompt: 'Is this a sales pitch?' }]
  ])('cannot make a rule on %s move or mark a real conversation', async (_name, conditions) => {
    add('acc|real')
    add('acc|real', forged)
    if (conditions.bundle) classify('acc|real', { bundle: 'promo' })
    addRule(conditions, 'trash', 'markRead', 'star')
    await run()
    expect(folder('acc|real')).toBe('inbox')
    expect(db.getThreadDetail('acc|real')?.messages.some((m) => m.isRead)).toBe(false)
    expect(db.getThreadDetail('acc|real')?.isStarred).toBe(true)
  })

  it('is named once in the log as the reason a rule left the conversation alone', async () => {
    add('acc|real')
    add('acc|real', forged)
    addRule({ bodyContains: 'unsubscribe' }, 'trash')
    const starred = addRule({ bodyContains: 'unsubscribe' }, 'trash', 'star')
    // Two senders in one conversation is another reason, and not logged
    add('acc|mixed', { from: { name: 'Bob', email: 'bob@partner.example' } })
    add('acc|mixed', forged)
    const held = () => db.listAutopilotLogs().map((l) => [l.threadId, l.actionSummary, l.undoAction ?? null])
    await run()
    await run()
    const note = 'Left in place: your mail server did not confirm who sent the newest message'
    expect(held().filter(([, , undo]) => undo === null)).toEqual([['acc|real', note, null]])
    expect(held().find(([thread, , undo]) => thread === 'acc|real' && undo)).toEqual(['acc|real', `Starred · ${note}`, 'unstar'])
    // The first rule is not done with it: once the server is known to vouch for the mail, it acts
    db.toggleAutopilotRule(starred.id, false)
    const newest = db.getThreadDetail('acc|real')!.messages.at(-1)!
    db.setSenderVerdict(newest.id, { verified: true, refused: false })
    await run()
    expect(folder('acc|real')).toBe('trash')
  })

  it('is still moved when it stands alone', async () => {
    add('acc|alone', forged)
    addRule({ bodyContains: 'unsubscribe' }, 'archive')
    await run()
    expect(folder('acc|alone')).toBe('archive')
  })

  it('does not stop a rule the earlier messages meet themselves', async () => {
    add('acc|news', { senderVerified: false })
    add('acc|news', { senderVerified: false })
    addRule({ fromContains: alice.email, subjectContains: 'renewal' }, 'archive')
    await run()
    expect(folder('acc|news')).toBe('archive')
  })
})

describe('a message whose sender is vouched for', () => {
  it('lets a rule act on the whole conversation', async () => {
    add('acc|real')
    add('acc|real', { ...forged, senderVerified: true })
    addRule({ bodyContains: 'unsubscribe' }, 'trash')
    await run()
    expect(folder('acc|real')).toBe('trash')
  })

  it.each(['imap', 'outlook-local'] as const)('is not asked for where no server checks senders (%s)', async (provider) => {
    addAccount('desk', provider)
    for (const [thread, senderVerified] of [['desk|unchecked', undefined], ['desk|refused', false]] as const) {
      add(thread, { senderVerified })
      add(thread, { ...forged, senderVerified })
    }
    addRule({ bodyContains: 'unsubscribe' }, 'archive')
    await run()
    expect([folder('desk|unchecked'), folder('desk|refused')]).toEqual(['archive', 'inbox'])
  })
})

describe('Mark read', () => {
  it("leaves other people's unread mail in the conversation unread, and the preview says the same", async () => {
    add('acc|shared', { from: { name: 'Colleague', email: 'colleague@example.com' }, snippet: 'do not pay this' })
    add('acc|shared', { from: { name: 'Vendor', email: 'vendor@outside.example' }, subject: 'Invoice 7' })
    const rule = addRule({ subjectContains: 'invoice' }, 'markRead', 'star')
    const preview = await previewAutopilotRule(rule, db, secrets)
    expect(preview.matches.map((m) => m.actions)).toEqual([[{ type: 'star' }]])
    expect(preview.skippedBySafetyCount).toBe(1)
    await run()
    expect(db.getThreadDetail('acc|shared')?.messages.map((m) => m.isRead)).toEqual([false, false])
  })
})

describe('a rule that pre-drafts replies', () => {
  const drafted = (threadId: string) => Boolean(db.getPreDraft(threadId, { includeDismissed: true }))

  it('leaves out suspicious mail, muted senders, switched-off accounts and mail the user already answered', async () => {
    addAccount('off', 'imap')
    add('acc|ok')
    add('acc|scam', { scamWarning: 'Looks like a scam' })
    add('acc|phish')
    classify('acc|phish', { phishingRisk: 1 })
    add('acc|muted', { from: { name: 'M', email: 'muted@example.org' } })
    add('acc|muted-domain', { from: { name: 'M', email: 'x@quiet.example' } })
    add('off|account')
    add('acc|answered')
    add('acc|answered', { isSent: true, folderRole: 'sent', from: { name: 'Me', email: 'acc@example.com' }, to: [alice] })
    const s = db.getSettings()
    db.saveSettings({
      ...s,
      autopilot: { ...s.autopilot, preDraftDisabledAccountIds: ['off'], preDraftExcludedSenders: ['Muted@example.org', '@quiet.example'] }
    })
    addRule({ category: 'people' }, 'preDraft')
    await run()
    expect(['acc|ok', 'acc|scam', 'acc|phish', 'acc|muted', 'acc|muted-domain', 'off|account', 'acc|answered'].filter(drafted)).toEqual(['acc|ok'])
  })

  it('writes a few drafts per pass and gets to the rest later', async () => {
    for (let i = 0; i < 6; i++) add(`acc|t${i}`)
    addRule({ category: 'people' }, 'preDraft')
    await run()
    expect(model).toHaveBeenCalledTimes(4)
    await run()
    expect(model).toHaveBeenCalledTimes(6)
    await run()
    expect(model).toHaveBeenCalledTimes(6)
  })
})

describe('a rule question the provider keeps refusing', () => {
  it('is asked a few times, then only after a pause, and again at once when settings are saved', async () => {
    add('acc|refused')
    addRule({ aiPrompt: 'Is it urgent?' }, 'star')
    model.mockRejectedValue(new AIProviderError('refused (400)', { category: 'permanent', status: 400 }))
    for (let i = 0; i < 10; i++) await run()
    expect(model).toHaveBeenCalledTimes(3)
    vi.useFakeTimers({ now: Date.now() + 2 * HOUR, toFake: ['Date'] })
    try {
      for (let i = 0; i < 5; i++) await run()
      expect(model).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
    resetPreDraftRetryState()
    await run()
    expect(model).toHaveBeenCalledTimes(5)
  })
})

describe('a stored summary', () => {
  it('of the wrong shape is read back as text only', () => {
    add('acc|summary')
    classify('acc|summary', { summary: { gist: { a: 1 }, actionItems: 'x', keyDates: [{ b: 1 }, 'Friday'], providerLabel: 'p' } as never })
    db.updateThreadAiSummary('acc|summary', { gist: { a: 1 }, actionItems: 'x', keyDates: [{ b: 1 }, 'Friday'], providerLabel: 'p' } as never)
    expect(db.getThreadAiMeta('acc|summary')?.summary).toMatchObject({ gist: '', actionItems: [], keyDates: ['Friday'], providerLabel: 'p' })
  })
})

describe('a domain rule', () => {
  it('for an ending many owners share covers only that exact address part', () => {
    expect(senderMatches('deals@co.uk', '@co.uk')).toBe(true)
    expect(senderMatches('bank@mybank.co.uk', '@co.uk')).toBe(false)
    expect(senderMatches('bank@mybank.co.uk', 'co.uk')).toBe(false)
    expect(senderMatches('someone@example.com', '@com')).toBe(false)
    expect(senderMatches('x@com', '@com')).toBe(true)
    expect(senderMatches('a@mail.mybank.co.uk', '@mybank.co.uk')).toBe(true)
  })
})
