import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { handleToolCall } from '../src/main/mcp/tools'
import type { Message } from '../src/shared/types'

type Listed = { threads: { thread_id: string; from: string }[] }

let dir: string
let db: GlassmailDB

const shareWithAgents = (mcp: Partial<ReturnType<GlassmailDB['getSettings']>['mcp']> = {}): void => {
  const s = db.getSettings()
  db.saveSettings({ ...s, mcp: { ...s.mcp, enabled: true, hiddenFolders: [], ...mcp } })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-mcp-'))
  db = new GlassmailDB(dir)
  seedDemoDataIfEmpty(db)
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('local agent (MCP) privacy', () => {
  it('shows nothing when every account is hidden from agents', () => {
    shareWithAgents()
    expect((handleToolCall(db, 'search_mail', { query: '' }) as Listed).threads.length).toBeGreaterThan(0)

    shareWithAgents({ hiddenAccountIds: db.listAccounts().map((a) => a.id) })
    for (const tool of ['get_context', 'search_mail', 'overview', 'list_waiting', 'upcoming_calendar']) {
      const text = JSON.stringify(handleToolCall(db, tool, { query: '', days: 30 }))
      for (const a of db.listAccounts()) expect(text).not.toContain(a.email)
      expect(text).not.toContain('thread_id')
      expect(text).not.toContain('"title"')
    }
  })

  it('leaves out every thread a hidden sender or sender domain took part in', () => {
    shareWithAgents()
    const all = (handleToolCall(db, 'search_mail', { query: '' }) as Listed).threads
    const detail = db.getThreadDetail(all[0].thread_id)!
    const domain = detail.messages[0].from.email.split('@')[1]
    shareWithAgents({ hiddenSenders: [`@${domain.toUpperCase()}`] })
    const after = (handleToolCall(db, 'search_mail', { query: '' }) as Listed).threads
    expect(after.length).toBeLessThan(all.length)
    for (const t of after) {
      const participants = db.getThreadDetail(t.thread_id)!.messages.flatMap((m) => [m.from, ...m.to])
      expect(participants.some((p) => p.email.toLowerCase().endsWith(`@${domain}`))).toBe(false)
    }
  })

  it('keeps sender names, file types and calendar names inside the untrusted-content tag', () => {
    shareWithAgents()
    const found = handleToolCall(db, 'search_mail', { query: '' }) as Listed
    for (const t of found.threads) expect(t.from).toMatch(/^<email_content_\w+>.*<\/email_content_\w+>$/)

    const withFile = found.threads.find((t) => db.getThreadDetail(t.thread_id)!.messages.some((m) => m.attachments.length))!
    const thread = handleToolCall(db, 'read_thread', { thread_id: withFile.thread_id }) as {
      messages: { from: unknown; to: unknown; attachments: { mimeType: unknown }[] }[]
    }
    for (const m of thread.messages) {
      expect(m.from).toMatch(/^<email_content_/)
      expect(m.to).toMatch(/^<email_content_/)
      for (const a of m.attachments) expect(a.mimeType).toMatch(/^<email_content_/)
    }

    const cal = handleToolCall(db, 'upcoming_calendar', { days: 60 }) as { events: { calendar: unknown }[] }
    for (const e of cal.events) expect(e.calendar === '' || /^<email_content_/.test(String(e.calendar))).toBe(true)
  })

  it('opens the mail database read-only and never creates or changes its tables', () => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    const reader = new GlassmailDB(dir, { readOnly: true })
    expect(reader.listAccounts().length).toBeGreaterThan(0)
    expect(() => reader.saveSettings(reader.getSettings())).toThrow()
    ;(reader as unknown as { db: { close(): void } }).db.close()
    db = new GlassmailDB(dir)

    const empty = mkdtempSync(join(tmpdir(), 'everybox-mcp-empty-'))
    expect(() => new GlassmailDB(empty, { readOnly: true })).toThrow()
    rmSync(empty, { recursive: true, force: true })
  })

  // Adds one message to a thread of the first account; unread mail in the inbox unless told otherwise
  const addMessage = (threadId: string, m: Partial<Message> & { id: string }): string => {
    const accountId = db.listAccounts()[0].id
    const id = `${accountId}|${threadId}`
    db.upsertMessageAndThread(
      {
        accountId,
        threadId: id,
        remoteId: m.id,
        from: { name: 'Alice', email: 'alice@example.com' },
        to: [{ name: 'Me', email: 'me@example.com' }],
        cc: [],
        bcc: [],
        subject: 'Contract terms',
        snippet: 'Inbox wording',
        bodyText: 'Inbox wording',
        bodyHtml: '',
        date: Date.now() - 2 * 3600_000,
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
        ...m
      },
      threadId
    )
    return id
  }
  const listedIds = (query: string): string[] =>
    (handleToolCall(db, 'search_mail', { query }) as Listed).threads.map((t) => t.thread_id)

  it('lists a thread by its newest visible message and never matches text from a hidden folder', () => {
    shareWithAgents({ hiddenFolders: ['drafts', 'trash', 'junk'] })
    const threadId = addMessage('mixed-folders', { id: 'mixed-inbox' })
    addMessage('mixed-folders', {
      id: 'mixed-draft',
      subject: 'Re: Contract terms privatesubject',
      snippet: 'Unsent zanzibarword reply',
      bodyText: 'Unsent zanzibarword reply',
      date: Date.now() - 3600_000,
      isDraft: true,
      isRead: true,
      folderRole: 'drafts',
      folderName: 'Drafts',
      from: { name: 'Me', email: 'me@example.com' }
    })

    const found = handleToolCall(db, 'search_mail', { query: '' }) as { threads: { thread_id: string; snippet: string }[] }
    expect(found.threads.find((t) => t.thread_id === threadId)?.snippet).toContain('Inbox wording')
    for (const tool of ['search_mail', 'overview']) {
      const text = JSON.stringify(handleToolCall(db, tool, { query: '', days: 30 }))
      expect(text).not.toMatch(/zanzibarword|privatesubject/)
    }
    expect(listedIds('zanzibarword')).not.toContain(threadId)
    expect(listedIds('wording')).toContain(threadId)
  })

  it('leaves out a thread when a hidden sender wrote any message in it, not only the first one', () => {
    shareWithAgents({ hiddenSenders: ['hr@example.com'] })
    const threadId = addMessage('hidden-reply', { id: 'hidden-1', subject: 'Review notes' })
    addMessage('hidden-reply', {
      id: 'hidden-2',
      subject: 'Re: Review notes',
      from: { name: 'HR', email: 'hr@example.com' },
      date: Date.now() - 3600_000
    })
    addMessage('hidden-reply', { id: 'hidden-3', subject: 'Re: Review notes', date: Date.now() - 1800_000 })

    expect(listedIds('')).not.toContain(threadId)
    expect(listedIds('Review')).not.toContain(threadId)
    expect(JSON.stringify(handleToolCall(db, 'overview', { days: 30 }))).not.toContain(threadId)
  })
})
