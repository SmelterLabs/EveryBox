import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Account, AutopilotLogEntry, Message, VoiceProfile } from '../src/shared/types'

let dir: string
let db: GlassmailDB
const NOW = Date.now()
const DAY = 86_400_000

const addAccount = (id: string): void =>
  db.upsertAccount({
    id,
    provider: 'imap',
    name: id,
    email: `me@${id}.example`,
    color: '#000000',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account)

function store(thread: string, id: string, m: Partial<Message> & { accountId?: string } = {}): string {
  const accountId = m.accountId ?? 'a'
  db.upsertMessageAndThread(
    {
      id: `${accountId}|${id}`,
      accountId,
      threadId: `${accountId}|${thread}`,
      remoteId: id,
      messageIdHeader: `<${id}@mail.example>`,
      from: { name: 'Pat', email: 'pat@partner.example' },
      to: [{ name: '', email: 'me@a.example' }],
      cc: [],
      bcc: [],
      subject: `Subject ${thread}`,
      snippet: '',
      bodyText: 'text',
      bodyHtml: '',
      date: NOW - DAY,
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
    thread
  )
  return `${accountId}|${thread}`
}
const rows = (sql: string, ...p: string[]) => db.db.prepare(sql).all(...p) as Record<string, unknown>[]
const log = (id: string, threadId: string): AutopilotLogEntry =>
  ({ id, ruleId: 'r', ruleName: 'Rule', threadId, threadSubject: 'Secret deal', actionSummary: 'Archived', createdAt: NOW }) as AutopilotLogEntry
const derived = (threadId: string, at = NOW): void => {
  db.db.prepare("INSERT INTO thread_ai_meta (thread_id, classified_msg_at, bundle, summary_json, updated_at) VALUES (?, 1, 'fyi', 'the gist', ?)").run(threadId, at)
  db.db.prepare("INSERT INTO thread_predrafts (thread_id, account_id, subject, body, provider_label, created_at) VALUES (?, 'a', 's', 'reply', 'x', ?)").run(threadId, at)
  db.db.prepare("INSERT INTO autopilot_rule_answers (rule_id, thread_id, question, message_at, matched) VALUES ('r', ?, 'q', ?, 1)").run(threadId, at)
  db.addAutopilotLog({ ...log(`log-${threadId}`, threadId), createdAt: at })
}
const leftover = (threadId: string) => [
  ...['thread_ai_meta', 'thread_predrafts', 'autopilot_rule_answers'].map((t) => rows(`SELECT 1 FROM ${t} WHERE thread_id = ?`, threadId).length),
  rows('SELECT thread_subject AS s FROM autopilot_logs WHERE thread_id = ?', threadId).map((r) => r.s)
]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-forget-'))
  db = new GlassmailDB(dir)
  addAccount('a')
  addAccount('b')
})
afterEach(() => {
  try {
    db.db.close()
  } catch {
    // closed by the test
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('a conversation deleted for good', () => {
  it('takes its summary, reply draft, rule answers and logged subject with it', () => {
    const t = store('t', 'm')
    derived(t)
    db.deleteThreadsPermanently([t])
    expect(leftover(t)).toEqual([0, 0, 0, [null]])
  })

  it('takes them along when only the received mail goes and the own reply stays', () => {
    const t = store('t', 'm', { folderRole: 'trash', folderName: 'Trash' })
    store('t', 'reply', { isSent: true, folderRole: 'sent', folderName: 'Sent', date: NOW })
    derived(t)
    expect(db.deleteMessagesInFolder([t], 'trash')).toMatchObject([{ partial: true }])
    expect(db.getThreadDetail(t)?.messages.map((m) => m.remoteId)).toEqual(['reply'])
    expect(leftover(t)).toEqual([0, 0, 0, [null]])
  })

  it('takes them along when it was deleted for good somewhere else, but not when a draft is saved again', () => {
    const t = store('t', 'm')
    store('t', 'draft', { isDraft: true, folderRole: 'drafts', folderName: 'Drafts', date: NOW })
    derived(t)
    db.removeLocalMessagesByRemoteIds('a', ['draft'], 'drafts')
    expect(leftover(t)).toEqual([1, 1, 1, ['Secret deal']])
    store('t', 'reply', { isSent: true, folderRole: 'sent', folderName: 'Sent', date: NOW })
    db.removeLocalMessagesByRemoteIds('a', ['m'])
    expect(leftover(t)).toEqual([0, 0, 0, [null]])
  })

  it('is forgotten without reading the whole rule history for each conversation', () => {
    const plan = (sql: string): string => rows(`EXPLAIN QUERY PLAN ${sql}`, 'x').map((r) => r.detail).join()
    expect(plan('DELETE FROM autopilot_rule_answers WHERE thread_id = ?')).toMatch(/^SEARCH/)
    expect(plan('UPDATE autopilot_logs SET thread_subject = NULL WHERE thread_id = ?')).toMatch(/^SEARCH/)
  })

  it('leaves nothing behind for long when a sync dropped it, and mail that is still there loses nothing', () => {
    const kept = store('kept', 'm')
    derived(kept, NOW - 30 * DAY)
    derived('a|gone', NOW - 30 * DAY)
    derived('a|just-now')
    db.forgetMissingThreads()
    expect(leftover('a|gone')).toEqual([0, 0, 0, [null]])
    expect(leftover('a|just-now')).toEqual([1, 1, 1, ['Secret deal']])
    expect(leftover(kept)).toEqual([1, 1, 1, ['Secret deal']])
  })

  it('and a sent scheduled message leaves no second copy, while one that waits, failed or was cancelled stays', () => {
    const add = db.db.prepare(
      "INSERT INTO scheduled_emails (id, account_id, to_json, subject, body_html, body_text, send_at, status) VALUES (?, 'a', '[]', 's', '', '', 1, ?)"
    )
    for (const status of ['pending', 'failed', 'cancelled', 'sent']) add.run(status, status)
    db.forgetMissingThreads()
    expect(rows('SELECT id FROM scheduled_emails ORDER BY id').map((r) => r.id)).toEqual(['cancelled', 'failed', 'pending'])
  })

  it('leaves no words in the search index on disk, once the index was tidied', () => {
    const tidy = (): number => {
      let steps = 0
      while (db.tidySearchIndex() && steps < 1000) steps++
      return steps
    }
    const onDisk = (): boolean => {
      db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      return readFileSync(join(dir, 'glassmail.sqlite')).includes('zebrafishsecret')
    }
    for (let i = 0; i < 30; i++) store(`o${i}`, `o${i}`, { bodyText: `other text number ${i}` })
    tidy()
    expect(db.tidySearchIndex()).toBe(false)

    const t = store('t', 'm', { bodyText: 'zebrafishsecret meeting' })
    db.deleteThreadsPermanently([t])
    expect(onDisk()).toBe(true)
    expect(tidy()).toBeGreaterThan(0)
    expect(onDisk()).toBe(false)
    expect(db.tidySearchIndex()).toBe(false)
    expect(db.searchThreads({ raw: '', textQuery: 'number', pills: [] }).length).toBe(30)
  })
})

describe('an account that is removed', () => {
  const profile = (email: string): void =>
    void db.db.prepare('INSERT INTO sender_profiles (sender_email, sender_domain, updated_at) VALUES (?, ?, 1)').run(email, email.split('@')[1])
  const suggestion = (id: string, email: string | null, domain: string | null): void =>
    void db.db
      .prepare("INSERT INTO habit_suggestions (id, kind, pattern_key, sender_email, sender_domain, title, reason, rule_prompt, created_at) VALUES (?, 'x', ?, ?, ?, 't', 'r', 'p', 1)")
      .run(id, id, email, domain)
  const voice = (id: string, accountIds: string[]): void =>
    db.upsertVoiceProfile({ id, kind: 'custom', name: id, accountIds, styleSummary: 'Curt', updatedAt: 1 } as unknown as VoiceProfile)

  it('takes what was learned from it, and only that', () => {
    store('t1', 'm1', { from: { name: '', email: 'only@a-work.example' } })
    store('t2', 'm2', { from: { name: '', email: 'no-reply@both.example' } })
    store('t3', 'm3', { accountId: 'b', from: { name: '', email: 'no-reply@both.example' } })
    derived('a|gone', NOW - DAY)
    db.db.prepare("INSERT INTO user_habit_events (id, sender_email, sender_domain, action, thread_id, created_at) VALUES ('h', 'old@a-work.example', 'a-work.example', 'trash', 'a|gone', 1)").run()
    for (const e of ['only@a-work.example', 'old@a-work.example', 'no-reply@both.example', 'unknown@else.example']) profile(e)
    suggestion('s1', 'only@a-work.example', 'a-work.example')
    suggestion('s2', null, 'a-work.example')
    suggestion('s3', 'no-reply@both.example', 'both.example')
    voice('mine', ['a'])
    voice('shared', ['a', 'b'])
    voice('general', [])
    db.setRawKv('imap_folder_state:a', '{}')

    db.deleteAccount('a')

    expect(leftover('a|gone')).toEqual([0, 0, 0, []])
    expect(rows('SELECT 1 FROM user_habit_events')).toEqual([])
    expect(rows('SELECT sender_email AS e FROM sender_profiles ORDER BY e').map((r) => r.e)).toEqual(['no-reply@both.example', 'unknown@else.example'])
    expect(rows('SELECT id FROM habit_suggestions').map((r) => r.id)).toEqual(['s3'])
    expect(db.listVoiceProfiles().map((v) => [v.id, v.accountIds]).sort()).toEqual([['general', []], ['shared', ['b']]])
    expect(db.getRawKv('imap_folder_state:a')).toBeFalsy()

    db.deleteAccount('b')
    expect(rows('SELECT 1 FROM sender_profiles')).toEqual([])
    expect(rows('SELECT 1 FROM habit_suggestions')).toEqual([])
    expect(db.listVoiceProfiles().map((v) => v.id)).toEqual(['general'])
  })
})

describe('a reminder "if no reply"', () => {
  const remind = (threadId: string): void =>
    void db.createReminder(`r-${threadId}`, { accountId: 'a', threadId, title: 'Chase', dueAt: NOW + DAY, onlyIfNoReply: true })
  const sent = { from: { name: 'Me', email: 'me@a.example' }, to: [{ name: '', email: 'pat@partner.example' }], isSent: true, folderRole: 'sent' as const }
  const later = { date: NOW + 60_000 }
  const open = (threadId: string): boolean => {
    db.autoCancelNoReplyReminders()
    return rows('SELECT 1 FROM reminders WHERE completed_at IS NULL AND thread_id = ?', threadId).length === 1
  }

  it.each<[string, Partial<Message>, boolean]>([
    ['the person written to', {}, false],
    ['a colleague of theirs the server vouches for', { from: { name: '', email: 'sam@partner.example' }, senderVerified: true }, false],
    ['a stranger', { from: { name: '', email: 'x@evil.example' }, senderVerified: true }, true],
    ['mail in Junk', { folderRole: 'junk' }, true],
    ['an unsent draft', { isDraft: true, folderRole: 'drafts' }, true]
  ])('answered by %s', (_who, m, stillOpen) => {
    const t = store('t', 'm1', sent)
    remind(t)
    store('t', 'm2', { ...later, ...m })
    expect(open(t)).toBe(stillOpen)
  })

  it('on received mail waits for whoever wrote before', () => {
    const t = store('t', 'm1')
    remind(t)
    store('t', 'm2', { ...later, from: { name: '', email: 'x@evil.example' } })
    expect(open(t)).toBe(true)
    store('t', 'm3', later)
    expect(open(t)).toBe(false)
  })
})

describe('what a rule remembers of the messages it handled', () => {
  const same = { messageIdHeader: '<same@id>' }

  it('tells two messages with one Message-ID apart, and two copies of one message not', () => {
    const t = store('t', 'm1', same)
    const before = db.getThreadInboundMessageKeys(t)
    expect(before).toEqual(['<same@id>'])
    db.addAutopilotLog(log('l1', t), before)
    store('t', 'm1-copy', { ...same, folderRole: 'archive' })
    expect(db.hasAutopilotProcessed('r', t, db.getThreadInboundMessageKeys(t))).toBe(true)
    store('t', 'm2', { ...same, date: NOW })
    expect(db.hasAutopilotProcessed('r', t, db.getThreadInboundMessageKeys(t))).toBe(false)
  })

  it('stays small, whatever the ids are and however often the rule runs', () => {
    for (let i = 0; i < 20; i++) {
      const t = store('t', `m${i}`, { messageIdHeader: `<${'x'.repeat(50_000)}${i}>` })
      db.addAutopilotLog(log(`l${i}`, t), db.getThreadInboundMessageKeys(t))
    }
    const size = Number(rows('SELECT SUM(LENGTH(message_keys_json)) AS n FROM autopilot_logs')[0].n)
    expect(size).toBeLessThan(5000)
    expect(db.hasAutopilotProcessed('r', 'a|t', db.getThreadInboundMessageKeys('a|t'))).toBe(true)
  })
})

describe('contacts learned from received mail', () => {
  it('never carry another address as their name', () => {
    store('t', 'm', { from: { name: 'jane@company.com', email: 'jane@cornpany.com' } })
    expect(db.searchContacts('jane@company.com')).toEqual([])
    expect(db.searchContacts('jane')).toMatchObject([{ email: 'jane@cornpany.com', name: '' }])
  })

  it('are not worked out from an address of absurd length', () => {
    const started = Date.now()
    db.upsertContact(`a@${'.'.repeat(200_000)}@b`, 'x', 'received', 1)
    store('t', 'm', { from: { name: '', email: `a@${'.'.repeat(200_000)}@b` } })
    db.backfillContactsFromMessages(true)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(db.searchContacts('a@')).toEqual([])
  }, 120_000)
})
