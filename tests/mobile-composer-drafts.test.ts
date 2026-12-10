import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  buildQuotedMessageBlock,
  buildReplyAllRecipients,
  buildReplySubject,
  combineBodyAndQuote,
  isDraftMeaningful,
  parseRecipientTokens,
  validateRecipients,
  type ComposeThreadSource,
  type LocalDraft
} from '../apps/mobile/src/compose/composerUtils'
import {
  DRAFTS_TABLE_SQL,
  deleteDraftByIdInDb,
  getDraftByIdFromDb,
  listDraftsFromDb,
  upsertDraftInDb,
  type DraftsSqlDb
} from '../apps/mobile/src/db/draftsDb'
import { buildPlainTextMessage, isValidSingleEmail } from '../apps/mobile/src/sync/mimeMessage'

function createNodeSqliteAdapter(db: DatabaseSync): DraftsSqlDb {
  return {
    execSync: (sql) => db.exec(sql),
    runSync: (sql, params = []) => db.prepare(sql).run(...params),
    getAllSync: <T,>(sql: string, params: Array<string | number | null> = []) =>
      db.prepare(sql).all(...params) as T[],
    getFirstSync: <T,>(sql: string, params: Array<string | number | null> = []) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null
  }
}

describe('mobile composer recipient validation', () => {
  it('blocks send when To is empty and directs focus to To', () => {
    const res = validateRecipients({ to: [], cc: ['sam@northwind.example.com'], bcc: [] })
    expect(res.valid).toBe(false)
    expect(res.firstInvalidField).toBe('to')
    expect(res.errorMessage).toContain('at least one recipient')
  })

  it('flags malformed addresses in To, Cc, or Bcc matching mimeMessage rules', () => {
    const invalidTo = validateRecipients({
      to: ['maya@northwind.example.com', 'alex-invalid']
    })
    expect(invalidTo.valid).toBe(false)
    expect(invalidTo.firstInvalidField).toBe('to')
    expect(invalidTo.invalidEmails).toEqual(['alex-invalid'])
    expect(invalidTo.errorMessage).toBe('Fix or remove invalid email address before sending.')

    const invalidCc = validateRecipients({
      to: ['maya@northwind.example.com'],
      cc: ['bad@domain']
    })
    expect(invalidCc.valid).toBe(false)
    expect(invalidCc.firstInvalidField).toBe('cc')

    const invalidBcc = validateRecipients({
      to: ['maya@northwind.example.com'],
      bcc: ['not-an-email', 'also-bad']
    })
    expect(invalidBcc.valid).toBe(false)
    expect(invalidBcc.firstInvalidField).toBe('bcc')
    expect(invalidBcc.errorMessage).toBe('Fix or remove invalid email addresses before sending.')
  })

  it('commits pending recipient text, deduplicates, and passes mimeMessage build', () => {
    const res = validateRecipients({
      to: ['maya@northwind.example.com'],
      pendingTo: 'MAYA@northwind.example.com, <devon@foundry.example.com>',
      cc: [],
      pendingCc: 'sam@northwind.example.com; lee@northwind.example.com',
      bcc: ['audit@northwind.example.com']
    })
    expect(res.valid).toBe(true)
    expect(res.to).toEqual(['maya@northwind.example.com', 'devon@foundry.example.com'])
    expect(res.cc).toEqual(['sam@northwind.example.com', 'lee@northwind.example.com'])
    expect(res.bcc).toEqual(['audit@northwind.example.com'])

    for (const addr of [...res.to, ...res.cc, ...res.bcc]) {
      expect(isValidSingleEmail(addr)).toBe(true)
    }

    const raw = buildPlainTextMessage({
      fromEmail: 'alex@northwind.example.com',
      to: res.to,
      cc: res.cc,
      bcc: res.bcc,
      subject: 'Rollout plan',
      bodyText: 'Looks good.',
      inReplyTo: '<msg-42@northwind.example.com>'
    })
    expect(raw).toContain('To: maya@northwind.example.com, devon@foundry.example.com')
    expect(raw).toContain('Cc: sam@northwind.example.com, lee@northwind.example.com')
    expect(raw).toContain('Bcc: audit@northwind.example.com')
    expect(raw).toContain('In-Reply-To: <msg-42@northwind.example.com>')
  })

  it('parses recipient tokens across commas, semicolons, and whitespace', () => {
    expect(parseRecipientTokens('a@example.com, b@example.com; c@example.com\nd@example.com')).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
      'd@example.com'
    ])
  })
})

describe('mobile composer Reply All and Forward helpers', () => {
  const multiPartyThread: ComposeThreadSource = {
    id: 't-rollout',
    accountId: 'acc-work',
    accountEmail: 'alex@northwind.example.com',
    subject: 'Q3 Importer Rollout Plan',
    snippet: 'Thanks for the feedback on section 3.',
    latestFrom: { name: 'Maya Okafor', email: 'maya@northwind.example.com' },
    dateLabel: 'Tue',
    timeLabel: '9:18 AM',
    messages: [
      {
        fromName: 'Alex Rivera',
        fromEmail: 'alex@northwind.example.com',
        toLabel: 'to maya@northwind.example.com, sam@northwind.example.com',
        dateLabel: 'Mon',
        timeLabel: '3:40 PM',
        body: 'Sharing the draft rollout plan.',
        isSelf: true,
        messageIdHeader: '<msg-1@northwind.example.com>'
      },
      {
        fromName: 'Sam Patel',
        fromEmail: 'sam@northwind.example.com',
        toLabel: 'to alex@northwind.example.com, maya@northwind.example.com, priya@northwind.example.com',
        dateLabel: 'Mon',
        timeLabel: '4:15 PM',
        body: 'Looks good from infra.',
        isSelf: false,
        messageIdHeader: '<msg-2@northwind.example.com>'
      },
      {
        fromName: 'Maya Okafor',
        fromEmail: 'maya@northwind.example.com',
        toLabel: 'to ALEX@northwind.example.com, sam@northwind.example.com',
        dateLabel: 'Tue',
        timeLabel: '9:18 AM',
        body: 'Thanks for the feedback on section 3.\nLet us split the importer from migration.',
        isSelf: false,
        messageIdHeader: '<msg-3@northwind.example.com>'
      }
    ]
  }

  it('populates Reply All with latest sender in To and other participants in Cc without active account', () => {
    const res = buildReplyAllRecipients(
      multiPartyThread,
      multiPartyThread.messages,
      'alex@northwind.example.com'
    )
    expect(res.to).toEqual(['maya@northwind.example.com'])
    expect(res.cc).toEqual(['sam@northwind.example.com', 'priya@northwind.example.com'])
    expect([...res.to, ...res.cc].map((e) => e.toLowerCase())).not.toContain(
      'alex@northwind.example.com'
    )
  })

  it('avoids duplicate Re: and Fwd: prefixes in subjects', () => {
    expect(buildReplySubject('Q3 Rollout', 'Reply All')).toBe('Re: Q3 Rollout')
    expect(buildReplySubject('Re: Q3 Rollout', 'Reply All')).toBe('Re: Q3 Rollout')
    expect(buildReplySubject('Q3 Rollout', 'Forward')).toBe('Fwd: Q3 Rollout')
    expect(buildReplySubject('Fwd: Q3 Rollout', 'Forward')).toBe('Fwd: Q3 Rollout')
  })

  it('builds a readable quoted block for Reply All with In-Reply-To preserved', () => {
    const quote = buildQuotedMessageBlock(multiPartyThread, multiPartyThread.messages, 'Reply All')
    expect(quote.inReplyTo).toBe('<msg-3@northwind.example.com>')
    expect(quote.previewLine).toContain('Maya wrote: Thanks for the feedback on section 3.')
    expect(quote.fullQuoteText).toContain('Maya Okafor <maya@northwind.example.com> wrote:')
    expect(quote.fullQuoteText).toContain('> Thanks for the feedback on section 3.')
    expect(combineBodyAndQuote('I will review today.', quote.fullQuoteText)).toContain(
      'I will review today.\n\nOn Tue, 9:18 AM'
    )
  })

  it('builds a readable forwarded message block for Forward without In-Reply-To', () => {
    const quote = buildQuotedMessageBlock(multiPartyThread, multiPartyThread.messages, 'Forward')
    expect(quote.inReplyTo).toBe('')
    expect(quote.fullQuoteText).toContain('---------- Forwarded message ----------')
    expect(quote.fullQuoteText).toContain('From: Maya Okafor <maya@northwind.example.com>')
    expect(quote.fullQuoteText).toContain('Date: Tue, 9:18 AM')
    expect(quote.fullQuoteText).toContain('Subject: Q3 Importer Rollout Plan')
    expect(quote.fullQuoteText).toContain('Thanks for the feedback on section 3.')
  })

  it('detects whether a draft has meaningful content', () => {
    expect(isDraftMeaningful({ to: [], cc: [], bcc: [], subject: '  ', body: '' })).toBe(false)
    expect(
      isDraftMeaningful({ to: ['a@example.com'], cc: [], bcc: [], subject: '', body: '' })
    ).toBe(true)
    expect(isDraftMeaningful({ to: [], cc: [], bcc: [], subject: '', body: 'Hello' })).toBe(true)
  })
})

describe('mobile SQLite drafts persistence (schema v5)', () => {
  it('persists, updates, lists, deletes, and cascades drafts in SQLite', () => {
    const rawDb = new DatabaseSync(':memory:')
    const db = createNodeSqliteAdapter(rawDb)
    db.execSync('PRAGMA foreign_keys = ON;')
    db.execSync(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL
      );
    `)
    db.execSync(DRAFTS_TABLE_SQL)
    db.runSync('INSERT INTO accounts (id, email) VALUES (?, ?);', [
      'acc-work',
      'alex@northwind.example.com'
    ])

    const draft1: LocalDraft = {
      id: 'draft-1',
      accountId: 'acc-work',
      threadId: 't-rollout',
      mode: 'Reply All',
      to: ['maya@northwind.example.com'],
      cc: ['sam@northwind.example.com'],
      bcc: ['audit@northwind.example.com'],
      subject: 'Re: Q3 Importer Rollout Plan',
      body: 'I will review section 3 today.',
      quotedText: '> Thanks for the feedback',
      quotedPreview: 'On Tue, Maya wrote: Thanks for the feedback',
      inReplyTo: '<msg-3@northwind.example.com>',
      updatedAt: 1_700_000_001_000
    }
    const draft2: LocalDraft = {
      id: 'draft-2',
      accountId: 'acc-work',
      threadId: null,
      mode: 'New Message',
      to: ['devon@foundry.example.com'],
      cc: [],
      bcc: [],
      subject: 'Icon grid',
      body: 'Looks crisp.',
      quotedText: '',
      quotedPreview: '',
      inReplyTo: '',
      updatedAt: 1_700_000_002_000
    }

    upsertDraftInDb(db, draft1)
    upsertDraftInDb(db, draft2)

    const listed = listDraftsFromDb(db)
    expect(listed.map((d) => d.id)).toEqual(['draft-2', 'draft-1'])

    const restored = getDraftByIdFromDb(db, 'draft-1')
    expect(restored).toEqual(draft1)

    // Update existing draft
    const updated1: LocalDraft = {
      ...draft1,
      body: 'Reviewed section 3 — looks ready.',
      updatedAt: 1_700_000_005_000
    }
    upsertDraftInDb(db, updated1)
    expect(listDraftsFromDb(db).map((d) => d.id)).toEqual(['draft-1', 'draft-2'])
    expect(getDraftByIdFromDb(db, 'draft-1')?.body).toBe('Reviewed section 3 — looks ready.')

    // Delete single draft
    deleteDraftByIdInDb(db, 'draft-2')
    expect(listDraftsFromDb(db).map((d) => d.id)).toEqual(['draft-1'])

    // Account deletion cascades drafts
    db.runSync('DELETE FROM accounts WHERE id = ?;', ['acc-work'])
    expect(listDraftsFromDb(db)).toEqual([])

    rawDb.close()
  })
})

describe('mobile composer honest UI & schema version guards', () => {
  it('removes unwired schedule, formatting, and attachment controls from compose.tsx', () => {
    const composeSrc = readFileSync(
      resolve(__dirname, '../apps/mobile/app/compose.tsx'),
      'utf8'
    )
    expect(composeSrc).not.toContain('Toggle schedule send')
    expect(composeSrc).not.toContain('scheduledLabel')
    expect(composeSrc).not.toContain('Attach file')
    expect(composeSrc).not.toContain('Paperclip')
    expect(composeSrc).not.toContain('Clock')
  })

  it('keeps mobileDatabase.ts at schema version >= 5 with drafts migration', () => {
    const dbSrc = readFileSync(
      resolve(__dirname, '../apps/mobile/src/db/mobileDatabase.ts'),
      'utf8'
    )
    const versionMatch = dbSrc.match(/const CURRENT_SCHEMA_VERSION = (\d+)/)
    expect(versionMatch).not.toBeNull()
    expect(Number(versionMatch?.[1])).toBeGreaterThanOrEqual(5)
    expect(dbSrc).toContain('if (version < 5)')
  })
})
