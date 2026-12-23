import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false }
}))
const decide = vi.hoisted(() => vi.fn())
vi.mock('../src/main/ai/decisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/ai/decisions')>()),
  evaluateEmailDecisions: decide
}))

const { AIUnconfiguredError, BackgroundAILimitError, UnattendedAINotAllowedError } = await import('../src/main/ai/provider')
const { GlassmailDB } = await import('../src/main/db/database')
const { TriageWorker } = await import('../src/main/ai/triage-worker')

const phishing = {
  bundle: 'security', urgency: 1, needsReply: false, replyConfidence: 0, autoDraftWorthy: false, hasImplicitEvent: false,
  aiReason: 'High phishing or scam risk detected.', phishingRisk: 2, matchedRuleIds: [], modelLabel: 'Fast AI', providerUsed: 'local-fast', latencyMs: 1
}
let dir: string
let db: InstanceType<typeof GlassmailDB>
let worker: InstanceType<typeof TriageWorker>
let seq = 0

beforeEach(() => {
  decide.mockReset()
  decide.mockResolvedValue(phishing)
  dir = mkdtempSync(join(tmpdir(), 'everybox-triage-trust-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({ id: 'acc', provider: 'imap', name: 'A', email: 'me@example.com', color: '#4f46e5', signatureHtml: '', calendarEnabled: false, isEnabled: true, syncStatus: 'idle' } as Account)
  worker = new TriageWorker(db, { get: () => undefined } as never, () => {}, { debounceMs: 0 })
})
afterEach(() => {
  worker.stop()
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

function add(id: string, over: Partial<Message> = {}): string {
  seq++
  db.upsertMessageAndThread(
    {
      id: `m${seq}`, threadId: id, accountId: 'acc', remoteId: String(seq), from: { name: 'Service', email: 'service@example.org' },
      to: [{ name: 'Me', email: 'me@example.com' }], cc: [], bcc: [], subject: 'News', snippet: 'text', bodyText: 'text', bodyHtml: '',
      date: Date.now() - 1000, isRead: false, isStarred: false, isDraft: false, isSent: false, folderRole: 'inbox', folderName: 'Inbox',
      labels: [], category: 'updates', hasAttachments: false, attachments: [], trackersBlocked: 0, ...over
    } as Message,
    id
  )
  return id
}
const background = async (id: string) => {
  worker.enqueueThreads([id])
  return vi.waitFor(() => {
    const meta = db.getThreadAiMeta(id)
    if (!meta) throw new Error('not classified yet')
    return meta
  })
}

describe('mail about account access', () => {
  it.each<[string, Partial<Message>]>([
    ['an unsubscribe link', { subject: 'Security alert: unrecognized device', unsubscribeUrl: 'https://attacker.example/u' }],
    ['an automated address', { subject: 'Your account has been suspended', from: { name: 'Bank', email: 'no-reply@attacker.example' } }],
    ['both', { subject: 'Verify your identity', unsubscribeUrl: 'https://a.example/u', from: { name: 'B', email: 'alerts@attacker.example' } }]
  ])('is checked for phishing although it has %s', async (_name, over) => {
    const meta = await background(add('t', over))
    expect(decide).toHaveBeenCalledTimes(1)
    expect(meta.phishingRisk).toBe(2)
    expect(meta.aiReason).toContain('phishing')
  })

  it.each([new AIUnconfiguredError(), new UnattendedAINotAllowedError()])('says it was not checked when no AI can be asked (%s)', async (err) => {
    decide.mockRejectedValue(err)
    const meta = await background(add('t', { subject: 'Security alert', unsubscribeUrl: 'https://a.example/u' }))
    expect(meta.modelLabel).toBe('tier0-rules')
    expect(meta.aiReason).toMatch(/not checked/i)
  })
})

describe('other automated mail', () => {
  it('still costs no AI request, and is not called something the user signed up for', async () => {
    const meta = await background(add('t', { unsubscribeUrl: 'https://a.example/u' }))
    expect(decide).not.toHaveBeenCalled()
    expect(meta.bundle).toBe('newsletter')
    expect(meta.aiReason).not.toMatch(/subscribed/i)
    const code = await background(add('t2', { signInCode: '123456', subject: 'Your code' }))
    expect(decide).not.toHaveBeenCalled()
    expect(code.aiReason).toMatch(/not checked/i)
  })

  it('is checked when the person asks to classify it again', async () => {
    const meta = await worker.classifyThreadNow(add('t', { unsubscribeUrl: 'https://a.example/u' }))
    expect(decide).toHaveBeenCalledTimes(1)
    expect(meta?.phishingRisk).toBe(2)
  })
})

describe('at the daily limit of cloud requests', () => {
  it('mail waits its turn and none is dropped', async () => {
    for (let i = 0; i < 6; i++) decide.mockRejectedValueOnce(new BackgroundAILimitError(5))
    const ids = ['a', 'b', 'c'].map((id) => add(id, { category: 'people' }))
    worker.enqueueThreads(ids)
    await vi.waitFor(() => expect(ids.every((id) => db.getThreadAiMeta(id))).toBe(true), { timeout: 5000 })
    expect(decide).toHaveBeenCalledTimes(9)
  })
})
