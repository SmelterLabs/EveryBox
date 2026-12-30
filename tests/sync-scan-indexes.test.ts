import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { createSyncIndexes, messagesFileNeedsUpdate, updateMessagesFile } from '../src/main/db/messages-layout'
import { StallDiagnosticsLogger, trackOperation } from '../src/main/diagnostics/stall-logger'
import type { Message } from '../src/shared/types'

const INDEXES = [
  'idx_messages_date_cover',
  'idx_messages_sent_date',
  'idx_messages_thread_id_id',
  'idx_messages_unjudged_sender',
  'idx_messages_with_files'
]

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

function store(id: string, accountId: string, over: Partial<Message> = {}): void {
  db.upsertMessageAndThread(
    {
      id,
      accountId,
      threadId: `${accountId}|t-${id}`,
      remoteId: `r-${id}`,
      from: { name: 'Sender', email: 'sender@example.org' },
      to: [{ name: 'User', email: 'user@example.org' }],
      cc: [],
      bcc: [],
      subject: 'Hello',
      snippet: 'Hello',
      bodyText: 'Hello',
      bodyHtml: '<p>Hello</p>',
      date: 1_700_000_000_000,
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
      ...over
    },
    `t-${id}`
  )
}

/** The plan SQLite picks for the one statement that `read` runs. The app collects no table statistics, so neither does this. */
function planOf(read: () => unknown): string {
  const spy = vi.spyOn(raw, 'prepare')
  read()
  const sql = spy.mock.calls.map(([text]) => text)
  spy.mockRestore()
  expect(sql).toHaveLength(1)
  return explain(sql[0])
}

function explain(sql: string): string {
  const holes = Array.from(sql.matchAll(/\?/g), () => 1)
  return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...holes) as { detail: string }[]).map((r) => r.detail).join(' | ')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-sync-scan-'))
  db = new GlassmailDB(dir)
  raw = db.db
  for (const id of ['acc-1', 'acc-10']) {
    db.upsertAccount({ id, name: id, email: `${id}@example.org`, provider: 'imap', color: '#3b82f6', isEnabled: true, calendarEnabled: false })
  }
})

afterEach(() => {
  raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('reads that open every background sync', () => {
  it('finds mail without a sender verdict from its own index, in date order', () => {
    store('acc-1|old', 'acc-1', { date: 1 })
    store('acc-1|new', 'acc-1', { date: 3 })
    store('acc-1|mid', 'acc-1', { date: 2, folderRole: 'archive', folderName: 'Archive' })
    store('acc-1|judged', 'acc-1', { date: 4, senderVerified: true })
    store('acc-1|sent', 'acc-1', { date: 5, isSent: true, folderRole: 'sent', folderName: 'Sent' })
    store('acc-1|draft', 'acc-1', { date: 6, isDraft: true, folderRole: 'drafts', folderName: 'Drafts' })
    store('acc-10|other', 'acc-10', { date: 7 })
    const ids = (): string[] => db.listMailWithoutSenderVerdict('acc-1', 5000).map((m) => m.id)
    expect(ids()).toEqual(['acc-1|new', 'acc-1|mid', 'acc-1|old'])
    db.setSenderVerdict('acc-1|new', { verified: false, refused: false })
    expect(ids()).toEqual(['acc-1|mid', 'acc-1|old'])

    const plan = planOf(ids)
    expect(plan).toContain('idx_messages_unjudged_sender (account_id=?)')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  it('keeps the per-folder question of IMAP on the folder index', () => {
    for (const folder of [{ role: 'inbox', name: 'Inbox' }, { role: 'custom', name: 'Work' }]) {
      expect(planOf(() => db.listMailWithoutSenderVerdict('acc-1', 500, folder))).toContain(
        'idx_messages_account_folder_date (account_id=? AND folder_role=?)'
      )
    }
  })

  it('finds messages whose files are missing without reading a message row', () => {
    const file = { id: 'a1', messageId: 'acc-1|has', filename: 'a.pdf', mimeType: 'application/pdf', size: 1, isInline: false }
    store('acc-1|has', 'acc-1', { hasAttachments: true, attachments: [file] })
    store('acc-1|lost', 'acc-1', { hasAttachments: true })
    store('acc-1|none', 'acc-1')
    store('acc-10|lost', 'acc-10', { hasAttachments: true })
    expect([...db.getRemoteIdsMissingAttachments('acc-1')]).toEqual(['r-acc-1|lost'])
    expect(planOf(() => db.getRemoteIdsMissingAttachments('acc-1'))).toContain('COVERING INDEX idx_messages_with_files')
  })

  it('reads the newest sent mail for the people written to, without sorting all of it', () => {
    for (let i = 0; i < 505; i++) {
      store(`acc-1|s${i}`, 'acc-1', { date: 1000 + i, isSent: true, folderRole: 'sent', folderName: 'Sent', to: [{ name: '', email: `p${i}@example.org` }] })
    }
    store('acc-1|forged', 'acc-1', { date: 9000, isSent: true, to: [{ name: '', email: 'forged@example.org' }] })
    const known = db.getKnownCorrespondentEmails()
    expect(known.size).toBe(500)
    expect(known.has('p504@example.org') && known.has('p5@example.org')).toBe(true)
    expect(known.has('p4@example.org') || known.has('forged@example.org')).toBe(false)

    const plan = planOf(() => db.getKnownCorrespondentEmails())
    expect(plan).toContain('idx_messages_sent_date (folder_role=?)')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  it('moves no other read of sent mail to a slower index', () => {
    // One account's own sent mail, and the startup clean-up of misfiled mail
    const recentSentPlan = explain(
      "SELECT mb.body_text FROM messages m JOIN message_bodies mb ON mb.message_id = m.id WHERE m.account_id = ? AND m.is_sent = 1 AND m.folder_role = 'sent' AND LENGTH(mb.body_text) > 15 ORDER BY m.date DESC LIMIT ?"
    )
    expect(recentSentPlan).toContain('idx_messages_account_folder_date (account_id=? AND folder_role=?)')
    expect(recentSentPlan).not.toContain('TEMP B-TREE')
    expect(explain('SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.is_sent = 1')).toContain(
      'm USING INDEX idx_messages_sent_folder (is_sent=?)'
    )
  })
})

describe('building the sync indexes in an existing mailbox', () => {
  const present = (): string[] =>
    (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all() as { name: string }[])
      .map((r) => r.name)
      .filter((name) => INDEXES.includes(name))

  it('asks for the update once, and an interrupted build goes on where it stopped', () => {
    const file = join(dir, 'glassmail.sqlite')
    expect(present()).toEqual(INDEXES)
    expect(messagesFileNeedsUpdate(file)).toBe(false)
    raw.exec('DROP INDEX idx_messages_with_files; DROP INDEX idx_messages_sent_date')
    expect(messagesFileNeedsUpdate(file)).toBe(true)
    const seen: number[] = []
    expect(updateMessagesFile(file, (f) => seen.push(f))).toBe(true)
    expect(seen).toEqual([0.5, 1])
    expect(present()).toEqual(INDEXES)
    expect(messagesFileNeedsUpdate(file)).toBe(false)
    expect(updateMessagesFile(file)).toBe(false)
  })

  it('still gives the right answers while an index is missing', () => {
    store('acc-1|a', 'acc-1', { hasAttachments: true })
    store('acc-1|s', 'acc-1', { isSent: true, folderRole: 'sent', folderName: 'Sent' })
    for (const name of INDEXES) raw.exec(`DROP INDEX ${name}`)
    expect(db.listMailWithoutSenderVerdict('acc-1', 50).map((m) => m.id)).toEqual(['acc-1|a'])
    expect([...db.getRemoteIdsMissingAttachments('acc-1')]).toEqual(['r-acc-1|a'])
    expect([...db.getKnownCorrespondentEmails()]).toEqual(['user@example.org'])
  })

  it('does nothing in a file without a messages table', () => {
    const empty = new DatabaseSync(':memory:')
    expect(createSyncIndexes(empty)).toBe(false)
    empty.close()
  })
})

describe('naming background work in the stall log', () => {
  it('writes the last named job into the line of a stall', () => {
    let now = 0
    const logger = new StallDiagnosticsLogger({ logDir: dir, now: () => now })
    expect(trackOperation('not:running', () => 1)).toBe(1)
    logger.start()
    trackOperation('sync:outlook-unjudged', () => (now += 5_000))
    logger.checkTick()
    logger.stop()
    expect(readFileSync(logger.getLogPath(), 'utf8')).toContain('lastOp=sync:outlook-unjudged lastOpAgeMs=0')
    expect(trackOperation('not:running', () => 2)).toBe(2)
  })
})
