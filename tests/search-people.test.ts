import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false }
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { parseNaturalLanguageSearch } = await import('../src/main/ai/nl-search')

let dir: string
let db: InstanceType<typeof GlassmailDB>
let seq = 0
const ME = { name: 'Me', email: 'me@example.com' }
const DANA = { name: 'Dana Whitfield', email: 'dwhitfield08@example.org' }

const addMessage = (m: Partial<Message> & { threadId: string }): void => {
  seq++
  db.upsertMessageAndThread(
    {
      id: `${m.threadId}-m${seq}`,
      accountId: 'acc',
      remoteId: String(seq),
      from: { name: 'Someone', email: 'someone@example.com' },
      to: [ME],
      cc: [],
      bcc: [],
      subject: 'Hello',
      snippet: 'hello',
      bodyText: 'hello',
      bodyHtml: '',
      date: Date.now() - seq * 60_000,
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
    m.threadId
  )
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-search-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({
    id: 'acc',
    provider: 'imap',
    name: 'acc',
    email: ME.email,
    color: '#888888',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account)
  // Mail the user sent to Dana, mail a school sent to Dana's address, and unrelated mail
  addMessage({ threadId: 'acc|sent-to-dana', from: ME, to: [DANA], isSent: true, folderRole: 'sent', folderName: 'Sent', subject: 'Portal upload' })
  addMessage({ threadId: 'acc|school', from: { name: 'Admissions', email: 'admit@school.example' }, to: [{ name: '', email: DANA.email }], subject: 'Housing' })
  addMessage({ threadId: 'acc|other', subject: 'Lunch' })
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('from: in the search box', () => {
  it('finds what the person sent, not what was sent to them', () => {
    addMessage({ threadId: 'acc|from-dana', from: DANA, subject: 'Tile samples' })
    const found = db.searchThreads(parseNaturalLanguageSearch('from:dana')).map((t) => t.id)
    expect(found).toEqual(['acc|from-dana'])
  })
})

describe('search parser: people', () => {
  it('reads "sent to <name>" as a recipient and does not take "from my ..." as a sender', () => {
    const p = parseNaturalLanguageSearch('Show me the last 3 emails that I sent to Danna from my personal account.')
    expect(p.to).toBe('Danna')
    expect(p.sentByMe).toBe(true)
    expect(p.from).toBeUndefined()
  })

  it('keeps the existing sender and operator forms', () => {
    expect(parseNaturalLanguageSearch('pdf from maya last week')).toMatchObject({ from: 'maya', attachmentType: 'pdf' })
    expect(parseNaturalLanguageSearch('to:dana@example.org budget')).toMatchObject({ to: 'dana@example.org', textQuery: 'budget' })
    expect(parseNaturalLanguageSearch('how to reset a password').to).toBeUndefined()
  })
})

describe('searching mail by person', () => {
  const ids = (q: string): string[] => db.searchThreads(parseNaturalLanguageSearch(q), ['acc']).map((t) => t.id)

  it('finds mail the user sent to a person by name, without mail others sent to that person', () => {
    expect(ids('emails I sent to Dana')).toEqual(['acc|sent-to-dana'])
  })

  it('still finds the person when the name is one letter off', () => {
    expect(ids('emails I sent to Danna')).toEqual(['acc|sent-to-dana'])
    expect(ids('sent to Whitfeild')).toEqual(['acc|sent-to-dana'])
  })

  it('"emails to <name>" covers everything addressed to that person', () => {
    expect(ids('emails to Dana').sort()).toEqual(['acc|school', 'acc|sent-to-dana'])
  })

  it('a name nobody in the contacts resembles finds nothing', () => {
    expect(ids('emails I sent to Zebediah')).toEqual([])
  })

  it('reports how far back stored sent mail goes', () => {
    const [range] = db.getStoredSentRange(['acc'])
    expect(range).toMatchObject({ email: ME.email, sentCount: 1 })
  })
})
