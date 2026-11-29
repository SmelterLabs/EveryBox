import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'

type Raw = { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): Record<string, unknown> | undefined } }

let dir: string
let db: GlassmailDB
let raw: Raw

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-accounts-'))
  db = new GlassmailDB(dir)
  seedDemoDataIfEmpty(db)
  raw = (db as unknown as { db: Raw }).db
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

const count = (sql: string, ...args: unknown[]): number => Number(raw.prepare(sql).get(...args)?.n)

describe('account data', () => {
  it('links contacts added at send time to the sending account', () => {
    const [account] = db.listAccounts()
    db.recordSentRecipients(account.id, ['Pat <pat@example.org>'])
    expect(count('SELECT COUNT(*) AS n FROM contact_accounts WHERE email = ? AND account_id = ?', 'pat@example.org', account.id)).toBe(1)
  })

  it("removes the account's drafts, reminders, queued actions and AI notes when it is deleted", () => {
    const [account] = db.listAccounts()
    const threadId = db.listThreads({ accountIds: [account.id], mailbox: 'inbox', limit: 1 })[0].id
    raw
      .prepare("INSERT INTO thread_predrafts (thread_id, account_id, subject, body, provider_label, created_at) VALUES (?, ?, 's', 'b', 'p', 1)")
      .run(threadId, account.id)
    raw.prepare("INSERT INTO reminders (id, account_id, thread_id, title, due_at, created_at) VALUES ('r1', ?, ?, 't', 1, 1)").run(account.id, threadId)
    raw.prepare("INSERT INTO offline_queue (id, account_id, action, payload_json, created_at) VALUES ('q1', ?, 'send', '{}', 1)").run(account.id)
    raw.prepare("INSERT INTO thread_ai_meta (thread_id, classified_msg_at, bundle, updated_at) VALUES (?, 1, 'people', 1)").run(threadId)
    raw.prepare("INSERT INTO autopilot_logs (id, rule_name, thread_id, action_summary, created_at) VALUES ('l1', 'r', ?, 'a', 1)").run(threadId)
    raw
      .prepare("INSERT INTO user_habit_events (id, sender_email, sender_domain, action, thread_id, created_at) VALUES ('h1', 'a@example.com', 'example.com', 'archive', ?, 1)")
      .run(threadId)

    db.deleteAccount(account.id)

    for (const table of ['thread_predrafts', 'reminders', 'thread_ai_meta', 'autopilot_logs', 'user_habit_events']) {
      expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = ?`, threadId)).toBe(0)
    }
    expect(count('SELECT COUNT(*) AS n FROM offline_queue WHERE account_id = ?', account.id)).toBe(0)
  })
})

describe('calendar invite lookup', () => {
  const setup = (): { event: { id: string; accountId: string }; otherAccountId: string } => {
    const events = db.listCalendarEvents(0, Date.now() + 365 * 86400_000)
    const event = events[0]
    raw.prepare("UPDATE calendar_events SET remote_id = 'evt-1_20260101' WHERE id = ?").run(event.id)
    const otherAccountId = db.listAccounts().find((a) => a.id !== event.accountId)!.id
    return { event, otherAccountId }
  }

  it('finds the event by its invite id only within the same account', () => {
    const { event, otherAccountId } = setup()
    expect(db.findCalendarEventForInvite(event.accountId, 'evt-1@google.com')?.id).toBe(event.id)
    expect(db.findCalendarEventForInvite(otherAccountId, 'evt-1@google.com')).toBeNull()
  })

  it('treats % and _ in an invite id as plain characters', () => {
    const { event } = setup()
    expect(db.findCalendarEventForInvite(event.accountId, '%')).toBeNull()
    expect(db.findCalendarEventForInvite(event.accountId, 'evt_1')).toBeNull()
    expect(db.findCalendarEventForInvite(event.accountId, 'ev%')).toBeNull()
  })

  it('looks an event up by id', () => {
    const { event } = setup()
    expect(db.getCalendarEventById(event.id)?.id).toBe(event.id)
    expect(db.getCalendarEventById('missing')).toBeNull()
  })

  it('does not count someone as written to because of a received message with a forged From line', () => {
    const [account] = db.listAccounts()
    const insert = (id: string, folderRole: string, to: string): void => {
      raw
        .prepare(
          "INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, to_json, cc_json, subject, date, is_sent, folder_role) VALUES (?, ?, ?, ?, ?, ?, '[]', 's', ?, 1, ?)"
        )
        .run(id, account.id, `${id}-thread`, id, JSON.stringify({ name: '', email: account.email }), JSON.stringify([{ name: '', email: to }]), Date.now(), folderRole)
    }
    // Only the messages table matters here, so its link to a thread row is not set up
    raw.prepare('PRAGMA foreign_keys = OFF').run()
    insert('forged-inbox', 'inbox', 'intruder@example.invalid')
    insert('forged-junk', 'junk', 'intruder2@example.invalid')
    insert('really-sent', 'sent', 'friend@example.org')
    const known = db.getKnownCorrespondentEmails()
    expect(known.has('friend@example.org')).toBe(true)
    expect(known.has('intruder@example.invalid')).toBe(false)
    expect(known.has('intruder2@example.invalid')).toBe(false)
  })
})
