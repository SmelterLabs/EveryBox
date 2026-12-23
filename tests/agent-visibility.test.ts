import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { handleToolCall } from '../src/main/mcp/tools'
import type { Account, CalendarEvent, Folder, MCPSettings, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB

const share = (mcp: Partial<MCPSettings> = {}): void => {
  const s = db.getSettings()
  db.saveSettings({ ...s, mcp: { ...s.mcp, enabled: true, hiddenFolders: ['junk', 'trash', 'drafts'], ...mcp } })
}

const DAY = 86_400_000
const NOW = Date.now()
function store(thread: string, id: string, m: Partial<Message> & { accountId?: string } = {}): string {
  const accountId = m.accountId ?? 'a'
  db.upsertMessageAndThread(
    {
      id: `${accountId}|${id}`,
      accountId,
      threadId: `${accountId}|${thread}`,
      remoteId: id,
      from: { name: 'Maya', email: 'maya@partner.example' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      bcc: [],
      subject: `Subject ${thread}`,
      snippet: `snippet ${id}`,
      bodyText: `body ${id}`,
      bodyHtml: '',
      date: NOW - 10 * DAY,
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
const pdf = (id: string) => ({
  hasAttachments: true,
  attachments: [{ id, filename: 'terms.pdf', mimeType: 'application/pdf', size: 1 }] as Message['attachments']
})
const draft = { isDraft: true, folderRole: 'drafts' as const, folderName: 'Drafts', date: NOW - DAY }

const search = (query: string): string[] =>
  (handleToolCall(db, 'search_mail', { query }) as { threads: { thread_id: string }[] }).threads.map((t) => t.thread_id)
const read = (thread_id: string) =>
  handleToolCall(db, 'read_thread', { thread_id }) as { error?: string; messages?: { body: string }[] }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-agents-'))
  db = new GlassmailDB(dir)
  for (const id of ['a', 'work']) {
    db.upsertAccount({
      id,
      provider: 'gmail',
      name: id,
      email: `${id}@example.com`,
      color: '#000000',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    } as Account)
  }
  share()
})
afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('what an agent can work out about messages it may not see', () => {
  it('is nothing from file types, attachments, dates or unread marks', () => {
    const t = store('t', 'm1')
    store('t', 'm2', { ...draft, ...pdf('f'), isRead: false })
    expect(search('pdf')).toEqual([])
    expect(search('has:attachment')).toEqual([])
    expect(search('is:unread')).toEqual([])
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    expect(search(`after:${day(NOW - 3 * DAY)}`)).toEqual([])
    expect(search(`before:${day(NOW - 5 * DAY)}`)).toEqual([t])
    store('t', 'm3', { ...pdf('g'), date: NOW - 9 * DAY })
    expect(search('pdf')).toEqual([t])
    expect(search('has:attachment')).toEqual([t])
  })

  it('is nothing in a folder whose name starts with an accented capital', () => {
    share({ hiddenFolders: ['Ärzte'] })
    store('t', 'm1')
    store('t', 'm2', { folderRole: 'custom', folderName: 'Ärzte', bodyText: 'diagnosis' })
    expect(search('diagnosis')).toEqual([])
  })

  it('is nothing about the people an account hidden from it writes to', () => {
    const t = store('t', 'm1', { from: { name: 'Katherine', email: 'k.d@partner.example' } })
    db.upsertContact('katharine@secret.example', 'Katharine', 'sent', 1, 'mail', 'work')
    db.upsertContact('k.d@partner.example', 'Kitty Deal', 'sent', 1, 'mail', 'work')
    share({ hiddenAccountIds: ['work'] })
    expect(search('from:katharine')).toEqual([t])
    expect(search('from:kitty')).toEqual([])
    expect(search('from:katherine')).toEqual([t])
  })
})

describe('what is kept from agents', () => {
  it('includes mail under a hidden Gmail label, everywhere', () => {
    const legal = store('legal', 'm1', { labels: ['INBOX', 'Legal'], isRead: false, date: NOW - DAY })
    const open = store('open', 'm2', { labels: ['INBOX', 'SENT'], isRead: false, date: NOW - DAY })
    share({ hiddenFolders: ['legal'] })
    expect(search('subject')).toEqual([open])
    expect(read(legal).error).toBeTruthy()
    expect(JSON.stringify(handleToolCall(db, 'overview', {}))).not.toContain(legal)
    expect((handleToolCall(db, 'get_context', {}) as { counts: { inboxTotal: number } }).counts.inboxTotal).toBe(1)
  })

  it('includes a draft and a trashed message after their conversation is archived', () => {
    const t = store('t', 'm1')
    store('t', 'm2', { ...draft, bodyText: 'unsent words', labels: ['DRAFT'] })
    store('t', 'm3', { folderRole: 'trash', folderName: 'Trash', bodyText: 'thrown away', labels: ['TRASH'] })
    db.moveThreads([t], 'archive')
    const text = JSON.stringify(read(t))
    expect(text).toContain('body m1')
    expect(text).not.toMatch(/unsent words|thrown away/)
    expect(search('unsent')).toEqual([])
  })

  it('includes a conversation whose Sent copy names a hidden person in Bcc', () => {
    const same = { messageIdHeader: '<x@mail.example>', from: { name: 'Me', email: 'me@example.com' }, subject: 'Note', bodyText: 'Note' }
    const t = store('t', 'm1', { ...same, isSent: true, folderRole: 'sent', bcc: [{ name: '', email: 'counsel@lawfirm.example' }] })
    store('t', 'm2', same)
    share({ hiddenSenders: ['@lawfirm.example'] })
    expect(db.getThreadDetail(t)!.messages).toHaveLength(1)
    expect(read(t).error).toBeTruthy()
    expect(search('note')).toEqual([])
  })

  it('includes meetings with hidden people', () => {
    const base = {
      accountId: 'a', calendarId: 'c', calendarName: 'C', allDay: false, status: 'confirmed', source: 'google', readOnly: false,
      startAt: NOW + 3600_000, endAt: NOW + 7200_000
    }
    const add = (id: string, over: Partial<CalendarEvent>) =>
      db.upsertCalendarEvent({ ...base, id, remoteId: id, title: id, attendees: [], ...over } as unknown as CalendarEvent)
    add('Lunch', {})
    add('Settlement', { organizer: { email: 'counsel@lawfirm.example' } })
    add('Prep', { attendees: [{ email: 'clerk@office.lawfirm.example' }] })
    add('Forever', { endAt: 9e15 })
    share({ hiddenSenders: ['lawfirm.example'] })
    for (const tool of ['upcoming_calendar', 'overview']) {
      const text = JSON.stringify(handleToolCall(db, tool, {}))
      expect(text).toContain('Lunch')
      expect(text).not.toMatch(/Settlement|Prep|Forever/)
    }
  })

  it('includes a hidden folder that is renamed', () => {
    const f = { id: 'a|Legal', accountId: 'a', remoteId: 'Legal', name: 'Legal', path: 'Legal', role: 'custom', unreadCount: 0, totalCount: 0 }
    db.upsertFolder(f as Folder)
    const t = store('t', 'm1', { folderRole: 'custom', folderName: 'Legal' })
    share({ hiddenFolders: ['junk', 'legal'] })
    db.renameFolderCascade('a|Legal', 'Counsel', 'Counsel')
    expect(db.getThreadMetadata(t)?.folderName).toBe('Counsel')
    expect(read(t).error).toBeTruthy()
    expect(db.getSettings().mcp.hiddenFolders).toEqual(['junk', 'legal', 'Counsel'])
  })
})
