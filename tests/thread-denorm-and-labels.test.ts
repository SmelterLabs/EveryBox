import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { deleteMessagesByIdsWithFts } from '../src/main/mail/imap-sync'
import type { Account, Folder, MailboxId, Message, ThreadSummary } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

const BASE = 1_700_000_000_000

function addAccount(id: string, provider: Account['provider'] = 'imap'): void {
  db.upsertAccount({
    id,
    name: `Account ${id}`,
    email: `${id}@example.org`,
    provider,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account)
}

function addFolder(accountId: string, name: string, path = name, role: Folder['role'] = 'custom'): Folder {
  const folder: Folder = {
    id: `${accountId}|${path}`,
    accountId,
    remoteId: path,
    name,
    path,
    role,
    unreadCount: 0,
    totalCount: 0
  }
  db.upsertFolder(folder)
  return folder
}

function store(
  overrides: Partial<Message> & { id: string; accountId: string; threadId: string; remoteId: string }
): void {
  db.upsertMessageAndThread(
    {
      from: { name: 'External', email: 'external@partner.example' },
      to: [{ name: 'User', email: `${overrides.accountId}@example.org` }],
      cc: [],
      bcc: [],
      subject: `Subject ${overrides.id}`,
      snippet: `Snippet ${overrides.id}`,
      bodyText: `Body ${overrides.id}`,
      bodyHtml: `<p>Body ${overrides.id}</p>`,
      date: BASE,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      ...overrides
    },
    overrides.threadId.split('|')[1] || overrides.threadId
  )
}

interface CapturedQuery {
  sql: string
  params: unknown[]
  plan: string
}

function captureQueries<T>(fn: () => T): { result: T; queries: CapturedQuery[] } {
  const origPrepare = raw.prepare.bind(raw)
  const queries: CapturedQuery[] = []
  const spy = vi.spyOn(raw, 'prepare').mockImplementation(((sql: string) => {
    const stmt = origPrepare(sql)
    const origAll = stmt.all.bind(stmt)
    const origGet = stmt.get.bind(stmt)
    const explain = (args: unknown[]): string => {
      try {
        return (origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[])
          .map((r) => r.detail)
          .join(' | ')
      } catch {
        return ''
      }
    }
    stmt.all = ((...args: unknown[]) => {
      queries.push({ sql, params: args, plan: explain(args) })
      return origAll(...(args as never[]))
    }) as typeof stmt.all
    stmt.get = ((...args: unknown[]) => {
      queries.push({ sql, params: args, plan: explain(args) })
      return origGet(...(args as never[]))
    }) as typeof stmt.get
    return stmt
  }) as typeof raw.prepare)

  try {
    return { result: fn(), queries }
  } finally {
    spy.mockRestore()
  }
}

/** Runs `listThreads` through the legacy un-denormalized SQL oracle for exact parity checks. */
function runLegacyListThreads(
  targetDb: GlassmailDB,
  opts: Parameters<GlassmailDB['listThreads']>[0]
): ThreadSummary[] {
  const priv = targetDb as unknown as {
    listThreadsLegacy: (o: Parameters<GlassmailDB['listThreads']>[0]) => ThreadSummary[]
  }
  return priv.listThreadsLegacy(opts)
}

/** Runs `getMailboxCounts` with `denormalizedThreads = false` to get the legacy SQL oracle counts. */
function runLegacyCounts(targetDb: GlassmailDB, accountIds?: string[]): Record<string, number> {
  const priv = targetDb as unknown as { denormalizedThreads: boolean }
  const prev = priv.denormalizedThreads
  priv.denormalizedThreads = false
  try {
    return targetDb.getMailboxCounts(accountIds)
  } finally {
    priv.denormalizedThreads = prev
  }
}

/** Seeds a rich multi-account corpus with mixed sent/received/draft/trash/junk/snoozed/starred/subs/custom threads. */
function seedRichCorpus(): void {
  const future = Date.now() + 3_600_000

  // 1. acc-1: Inbox thread with older external message + newer sent reply + draft
  store({
    id: 'acc-1|m-mix-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-mix',
    remoteId: 'mix-1',
    from: { name: 'Alice', email: 'alice@partner.example' },
    date: BASE + 10_000,
    isRead: true,
    isStarred: true,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX', 'Clients', 'Q4_2026']
  })
  store({
    id: 'acc-1|m-mix-2',
    accountId: 'acc-1',
    threadId: 'acc-1|t-mix',
    remoteId: 'mix-2',
    from: { name: 'Me', email: 'acc-1@example.org' },
    to: [{ name: 'Alice', email: 'alice@partner.example' }],
    snippet: 'My sent reply snippet',
    date: BASE + 50_000,
    isRead: true,
    isSent: true,
    folderRole: 'sent',
    folderName: 'Sent',
    labels: ['SENT']
  })
  store({
    id: 'acc-1|m-mix-3',
    accountId: 'acc-1',
    threadId: 'acc-1|t-mix',
    remoteId: 'mix-3',
    from: { name: 'Me', email: 'acc-1@example.org' },
    to: [{ name: 'Alice', email: 'alice@partner.example' }],
    snippet: 'My draft followup',
    date: BASE + 60_000,
    isRead: true,
    isDraft: true,
    folderRole: 'drafts',
    folderName: 'Drafts',
    labels: ['DRAFT']
  })

  // 2. acc-1: Inbox updates subscription thread
  store({
    id: 'acc-1|m-sub-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-sub',
    remoteId: 'sub-1',
    from: { name: 'Weekly News', email: 'news@digest.example' },
    date: BASE + 30_000,
    category: 'updates',
    isRead: false,
    unsubscribeUrl: 'https://digest.example/unsub',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX', 'Reading']
  })

  // 3. acc-1: Snoozed inbox thread (must be excluded from Inbox, included in Snoozed & All)
  store({
    id: 'acc-1|m-snooze-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-snooze',
    remoteId: 'snooze-1',
    from: { name: 'Bob', email: 'bob@partner.example' },
    date: BASE + 40_000,
    isRead: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX']
  })
  db.snoozeThreads(['acc-1|t-snooze'], future)

  // 4. acc-1: Pure sent thread (no external messages, waiting)
  store({
    id: 'acc-1|m-sent-only',
    accountId: 'acc-1',
    threadId: 'acc-1|t-sent-only',
    remoteId: 'sent-only',
    from: { name: 'Me', email: 'acc-1@example.org' },
    to: [{ name: 'Carol', email: 'carol@partner.example' }],
    snippet: 'Checking in',
    date: BASE + 70_000,
    isRead: true,
    isSent: true,
    folderRole: 'sent',
    folderName: 'Sent',
    labels: ['SENT']
  })

  // 5. acc-1: Pure draft thread
  store({
    id: 'acc-1|m-draft-only',
    accountId: 'acc-1',
    threadId: 'acc-1|t-draft-only',
    remoteId: 'draft-only',
    from: { name: 'Me', email: 'acc-1@example.org' },
    to: [{ name: 'Dan', email: 'dan@partner.example' }],
    snippet: 'Unsent draft',
    date: BASE + 25_000,
    isRead: true,
    isDraft: true,
    folderRole: 'drafts',
    folderName: 'Drafts',
    labels: ['DRAFT']
  })

  // 6. acc-1: Archive thread with older sent reply and newer external message + starred + custom label
  store({
    id: 'acc-1|m-arch-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-arch',
    remoteId: 'arch-1',
    from: { name: 'Me', email: 'acc-1@example.org' },
    date: BASE + 15_000,
    isRead: true,
    isSent: true,
    folderRole: 'sent',
    folderName: 'Sent',
    labels: ['SENT']
  })
  store({
    id: 'acc-1|m-arch-2',
    accountId: 'acc-1',
    threadId: 'acc-1|t-arch',
    remoteId: 'arch-2',
    from: { name: 'Eve', email: 'eve@partner.example' },
    date: BASE + 45_000,
    isRead: true,
    isStarred: true,
    folderRole: 'archive',
    folderName: 'Archive',
    labels: ['Clients']
  })

  // 7. acc-1: Trash thread with trashed received message, newer sent message in Sent, and trashed draft
  // Verifies received_at_all (trashed external) vs received_at, has_draft=0 (trashed draft), and Sent exclusion/inclusion
  store({
    id: 'acc-1|m-trash-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-trash',
    remoteId: 'trash-1',
    from: { name: 'Frank', email: 'frank@partner.example' },
    date: BASE + 20_000,
    isRead: false,
    isStarred: true,
    folderRole: 'trash',
    folderName: 'Trash',
    labels: ['TRASH', 'Clients']
  })
  store({
    id: 'acc-1|m-trash-2',
    accountId: 'acc-1',
    threadId: 'acc-1|t-trash',
    remoteId: 'trash-2',
    from: { name: 'Me', email: 'acc-1@example.org' },
    date: BASE + 80_000,
    isRead: true,
    isSent: true,
    folderRole: 'sent',
    folderName: 'Sent',
    labels: ['SENT']
  })
  store({
    id: 'acc-1|m-trash-3',
    accountId: 'acc-1',
    threadId: 'acc-1|t-trash',
    remoteId: 'trash-3',
    from: { name: 'Me', email: 'acc-1@example.org' },
    date: BASE + 85_000,
    isRead: true,
    isDraft: true,
    folderRole: 'trash',
    folderName: 'Trash',
    labels: ['TRASH']
  })

  // 8. acc-1: Junk thread (sent message also in junk -> must NOT appear in Sent)
  store({
    id: 'acc-1|m-junk-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t-junk',
    remoteId: 'junk-1',
    from: { name: 'Spammer', email: 'promo@spam.example' },
    date: BASE + 35_000,
    isRead: false,
    folderRole: 'junk',
    folderName: 'Junk',
    labels: ['SPAM']
  })
  store({
    id: 'acc-1|m-junk-sent',
    accountId: 'acc-1',
    threadId: 'acc-1|t-junk-sent',
    remoteId: 'junk-sent',
    from: { name: 'Me', email: 'acc-1@example.org' },
    date: BASE + 36_000,
    isRead: true,
    isSent: true,
    folderRole: 'junk',
    folderName: 'Junk',
    labels: ['SPAM']
  })

  // 9. acc-2 (Gmail): Custom folder thread with folderName='Clients' (empty labels_json on message -> matched by folder_name)
  store({
    id: 'acc-2|m-cust-1',
    accountId: 'acc-2',
    threadId: 'acc-2|t-cust',
    remoteId: 'cust-1',
    from: { name: 'Grace', email: 'grace@partner.example' },
    date: BASE + 55_000,
    isRead: false,
    folderRole: 'custom',
    folderName: 'Clients',
    labels: []
  })

  // 10. acc-2: Inbox self-sent copy (is_sent = 1 AND folder_role = 'inbox')
  store({
    id: 'acc-2|m-self-1',
    accountId: 'acc-2',
    threadId: 'acc-2|t-self',
    remoteId: 'self-1',
    from: { name: 'Me Two', email: 'acc-2@example.org' },
    to: [{ name: 'Me Two', email: 'acc-2@example.org' }],
    date: BASE + 65_000,
    isRead: false,
    isSent: true,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX', 'SENT']
  })

  // 11. acc-3: Subscription + starred inbox thread for 3-account subset tests
  store({
    id: 'acc-3|m-three-1',
    accountId: 'acc-3',
    threadId: 'acc-3|t-three',
    remoteId: 'three-1',
    from: { name: 'Alerts', email: 'alerts@vendor.example' },
    date: BASE + 90_000,
    isRead: false,
    isStarred: true,
    unsubscribeMailto: 'mailto:unsub@vendor.example',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX', 'Clients']
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-thread-denorm-'))
  db = new GlassmailDB(dir)
  raw = db.db
  addAccount('acc-1', 'imap')
  addAccount('acc-2', 'gmail')
  addAccount('acc-3', 'imap')
})

afterEach(() => {
  try {
    db.close()
  } catch {
    // closed by test
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('denormalized threads schema, WITHOUT ROWID thread_labels, and covering indexes', () => {
  it('creates all 7 denormalized columns, WITHOUT ROWID thread_labels with secondary thread_id index, and all targeted thread indexes', () => {
    const cols = (raw.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name)
    for (const col of [
      'received_at',
      'received_at_all',
      'sent_at',
      'draft_at',
      'latest_external_from_json',
      'has_draft',
      'has_sent'
    ]) {
      expect(cols).toContain(col)
    }

    const tlSql = (
      raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'thread_labels'").get() as {
        sql: string
      }
    ).sql
    expect(tlSql).toMatch(/WITHOUT\s+ROWID/i)
    expect(tlSql).toMatch(/PRIMARY\s+KEY\s*\(\s*label\s*,\s*received_at_all\s*,\s*thread_id\s*\)/i)
    expect(tlSql).toMatch(/ON\s+DELETE\s+CASCADE/i)

    const tlIndexes = (raw.prepare("PRAGMA index_list('thread_labels')").all() as { name: string }[]).map((r) => r.name)
    expect(tlIndexes).toContain('idx_thread_labels_thread')

    const threadIndexes = (raw.prepare("PRAGMA index_list('threads')").all() as { name: string }[]).map((r) => r.name)
    for (const idx of [
      'idx_threads_folder_received',
      'idx_threads_account_folder_received',
      'idx_threads_trash_junk_received',
      'idx_threads_active_received',
      'idx_threads_sent_at',
      'idx_threads_draft_at',
      'idx_threads_starred_received',
      'idx_threads_subs_received',
      'idx_threads_counts_cover'
    ]) {
      expect(threadIndexes).toContain(idx)
    }
  })
})

describe('bit-identical parity with legacy SQL oracle across all views and account filters', () => {
  const accountScopes: Array<{ label: string; accountIds?: string[] }> = [
    { label: 'all accounts (omitted)', accountIds: undefined },
    { label: 'all accounts (explicit)', accountIds: ['acc-1', 'acc-2', 'acc-3'] },
    { label: 'multi-account subset', accountIds: ['acc-1', 'acc-2'] },
    { label: 'solo acc-1', accountIds: ['acc-1'] },
    { label: 'solo acc-2', accountIds: ['acc-2'] }
  ]

  const viewCases: Array<{
    name: string
    opts: Omit<Parameters<GlassmailDB['listThreads']>[0], 'accountIds'>
  }> = [
    { name: 'inbox (all)', opts: { mailbox: 'inbox', category: 'all' } },
    { name: 'inbox (people)', opts: { mailbox: 'inbox', category: 'people' } },
    { name: 'inbox (updates)', opts: { mailbox: 'inbox', category: 'updates' } },
    { name: 'all', opts: { mailbox: 'all' } },
    { name: 'sent', opts: { mailbox: 'sent' } },
    { name: 'drafts', opts: { mailbox: 'drafts' } },
    { name: 'archive', opts: { mailbox: 'archive' } },
    { name: 'trash', opts: { mailbox: 'trash' } },
    { name: 'junk', opts: { mailbox: 'junk' } },
    { name: 'starred', opts: { mailbox: 'starred' } },
    { name: 'snoozed', opts: { mailbox: 'snoozed' } },
    { name: 'waiting', opts: { mailbox: 'waiting' } },
    { name: 'subscriptions', opts: { mailbox: 'subscriptions' } },
    { name: 'custom folder Clients', opts: { mailbox: 'custom' as MailboxId, folderName: 'Clients' } },
    { name: 'custom folder case-insensitive clients', opts: { mailbox: 'custom' as MailboxId, folderName: 'clients' } },
    { name: 'custom folder Q4_2026', opts: { mailbox: 'custom' as MailboxId, folderName: 'Q4_2026' } },
    { name: 'custom folder Trash', opts: { mailbox: 'custom' as MailboxId, folderName: 'Trash' } }
  ]

  it('matches legacy listThreads ordering, timestamps, latestExternalFrom, hasDraft, and getMailboxCounts across every view & account scope', () => {
    seedRichCorpus()

    for (const scope of accountScopes) {
      expect(db.getMailboxCounts(scope.accountIds), `counts parity (${scope.label})`).toEqual(
        runLegacyCounts(db, scope.accountIds)
      )

      for (const vc of viewCases) {
        const opts = { ...vc.opts, accountIds: scope.accountIds }
        const actual = db.listThreads(opts)
        const expected = runLegacyListThreads(db, opts)
        if (vc.opts.mailbox === 'waiting') {
          // Waiting now uses the consistent non-draft `latest_external_from_json` (never picking an unsent draft as external sender)
          expect(
            actual.map(({ latestExternalFrom: _unused, ...rest }) => rest),
            `${vc.name} (${scope.label})`
          ).toEqual(expected.map(({ latestExternalFrom: _unused, ...rest }) => rest))
          const mix = actual.find((t) => t.id === 'acc-1|t-mix')
          if (mix) expect(mix.latestExternalFrom?.email).toBe('alice@partner.example')
        } else if (vc.opts.folderName === 'clients') {
          // Case-insensitive folderName matches both folder_name and labels_json (identical to exact 'Clients')
          expect(actual, `${vc.name} (${scope.label})`).toEqual(
            db.listThreads({ ...opts, folderName: 'Clients' })
          )
        } else {
          expect(actual, `${vc.name} (${scope.label})`).toEqual(expected)
        }
      }
    }
  })
})

describe('EXPLAIN QUERY PLAN verification (zero full scans, zero TEMP B-TREE, covering counts)', () => {
  it('uses the targeted partial/covering indexes and WITHOUT ROWID thread_labels with zero TEMP B-TREE across all views', () => {
    seedRichCorpus()

    const checkPlan = (
      label: string,
      run: () => unknown,
      expectedIndex: string,
      opts: { allowMessagesSubqueryAfterLimit?: boolean; tablePattern?: RegExp } = {}
    ): void => {
      const { queries } = captureQueries(run)
      const mainQ = queries.find((q) => (opts.tablePattern ?? /FROM\s+threads\s+t\b/i).test(q.sql))
      expect(mainQ, `${label}: main query captured`).toBeDefined()
      expect(mainQ!.plan, `${label}: expected index ${expectedIndex}`).toContain(expectedIndex)
      expect(mainQ!.plan, `${label}: no TEMP B-TREE`).not.toContain('TEMP B-TREE')
      expect(mainQ!.plan, `${label}: no bare SCAN t`).not.toMatch(/\bSCAN t(?:\s|$)(?!USING)/)
      if (!opts.allowMessagesSubqueryAfterLimit) {
        expect(mainQ!.sql, `${label}: no messages subquery`).not.toMatch(/FROM\s+messages\b/i)
      }
    }

    // Inbox (all, subset, solo)
    checkPlan('inbox all', () => db.listThreads({ mailbox: 'inbox' }), 'idx_threads_folder_received (folder_role=?)')
    checkPlan(
      'inbox subset',
      () => db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1', 'acc-2'] }),
      'idx_threads_folder_received (folder_role=?)'
    )
    checkPlan(
      'inbox solo',
      () => db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1'] }),
      'idx_threads_account_folder_received (account_id=? AND folder_role=?)'
    )

    // Archive (all, solo)
    checkPlan('archive all', () => db.listThreads({ mailbox: 'archive' }), 'idx_threads_folder_received (folder_role=?)')
    checkPlan(
      'archive solo',
      () => db.listThreads({ mailbox: 'archive', accountIds: ['acc-1'] }),
      'idx_threads_account_folder_received (account_id=? AND folder_role=?)'
    )

    // All (default)
    checkPlan('all accounts', () => db.listThreads({ mailbox: 'all' }), 'idx_threads_active_received')
    checkPlan(
      'all subset',
      () => db.listThreads({ mailbox: 'all', accountIds: ['acc-1', 'acc-2'] }),
      'idx_threads_active_received'
    )
    checkPlan(
      'all solo',
      () => db.listThreads({ mailbox: 'all', accountIds: ['acc-1'] }),
      'idx_threads_active_received'
    )

    // Sent
    checkPlan('sent all', () => db.listThreads({ mailbox: 'sent' }), 'idx_threads_sent_at', {
      allowMessagesSubqueryAfterLimit: true
    })
    checkPlan(
      'sent solo',
      () => db.listThreads({ mailbox: 'sent', accountIds: ['acc-1'] }),
      'idx_threads_sent_at',
      { allowMessagesSubqueryAfterLimit: true }
    )

    // Drafts
    checkPlan('drafts all', () => db.listThreads({ mailbox: 'drafts' }), 'idx_threads_draft_at', {
      allowMessagesSubqueryAfterLimit: true
    })
    checkPlan(
      'drafts solo',
      () => db.listThreads({ mailbox: 'drafts', accountIds: ['acc-1'] }),
      'idx_threads_draft_at',
      { allowMessagesSubqueryAfterLimit: true }
    )

    // Trash & Junk
    checkPlan('trash all', () => db.listThreads({ mailbox: 'trash' }), 'idx_threads_trash_junk_received (folder_role=?)')
    checkPlan(
      'trash solo',
      () => db.listThreads({ mailbox: 'trash', accountIds: ['acc-1'] }),
      'idx_threads_trash_junk_received (folder_role=?)'
    )
    checkPlan('junk all', () => db.listThreads({ mailbox: 'junk' }), 'idx_threads_trash_junk_received (folder_role=?)')

    // Starred & Subscriptions
    checkPlan('starred all', () => db.listThreads({ mailbox: 'starred' }), 'idx_threads_starred_received')
    checkPlan(
      'starred solo',
      () => db.listThreads({ mailbox: 'starred', accountIds: ['acc-1'] }),
      'idx_threads_starred_received'
    )
    checkPlan('subscriptions all', () => db.listThreads({ mailbox: 'subscriptions' }), 'idx_threads_subs_received')
    checkPlan(
      'subscriptions solo',
      () => db.listThreads({ mailbox: 'subscriptions', accountIds: ['acc-1'] }),
      'idx_threads_subs_received'
    )

    // Custom / label folder driven from WITHOUT ROWID thread_labels PRIMARY KEY (zero LIKE)
    for (const accFilter of [undefined, ['acc-1', 'acc-2'], ['acc-1']]) {
      const { queries } = captureQueries(() =>
        db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients', accountIds: accFilter })
      )
      const q = queries.find((x) => /FROM\s+thread_labels\s+tl\b/i.test(x.sql))!
      expect(q).toBeDefined()
      expect(q.sql).not.toMatch(/labels_json\s+LIKE/i)
      expect(q.plan).toContain('SEARCH tl USING PRIMARY KEY (label=?)')
      expect(q.plan).not.toContain('TEMP B-TREE')
    }

    // getMailboxCounts uses COVERING INDEX idx_threads_counts_cover with zero messages reads
    for (const accFilter of [undefined, ['acc-1'], ['acc-1', 'acc-2']]) {
      const { queries } = captureQueries(() => db.getMailboxCounts(accFilter))
      const q = queries.find((x) => /FROM\s+threads\s+t\b/i.test(x.sql))!
      expect(q).toBeDefined()
      expect(q.sql).not.toMatch(/FROM\s+messages\b/i)
      expect(q.plan).toContain('USING COVERING INDEX idx_threads_counts_cover')
      if (accFilter) {
        expect(q.plan).toContain('SEARCH t USING COVERING INDEX idx_threads_counts_cover (account_id=?)')
      }
    }
  })
})

describe('mutation drift prevention across moves, renames, deletes, reconciles, and label updates', () => {
  const assertFullParity = (label: string): void => {
    expect(db.getMailboxCounts(), `${label}: counts all`).toEqual(runLegacyCounts(db))
    expect(db.getMailboxCounts(['acc-1']), `${label}: counts acc-1`).toEqual(runLegacyCounts(db, ['acc-1']))
    expect(db.getMailboxCounts(['acc-2']), `${label}: counts acc-2`).toEqual(runLegacyCounts(db, ['acc-2']))
    for (const mailbox of ['inbox', 'all', 'sent', 'drafts', 'archive', 'trash', 'junk', 'starred', 'subscriptions'] as MailboxId[]) {
      expect(db.listThreads({ mailbox }), `${label}: ${mailbox}`).toEqual(runLegacyListThreads(db, { mailbox }))
    }
  }

  it('keeps denormalized columns and thread_labels in exact sync through moveThreads, renameFolder, deleteFolderCascade, reconcile, and delete', () => {
    seedRichCorpus()
    const clientsFolder = addFolder('acc-1', 'Clients', 'Clients')
    const subFolder = addFolder('acc-1', 'Clients/VIP', 'Clients/VIP')
    const readingFolder = addFolder('acc-1', 'Reading', 'Reading')

    // 1. Move mixed inbox+sent+draft thread to Trash -> draft_at becomes NULL, disappears from Drafts & Clients
    db.moveThreads(['acc-1|t-mix'], 'trash', 'Trash')
    assertFullParity('after move mix -> trash')
    expect(db.listThreads({ mailbox: 'drafts' }).map((t) => t.id)).not.toContain('acc-1|t-mix')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients' }).map((t) => t.id)).not.toContain(
      'acc-1|t-mix'
    )

    // 2. Undo move from Trash -> restores Inbox, Drafts, and Clients label
    db.moveThreads(['acc-1|t-mix'], 'inbox', 'Inbox', { undo: true })
    assertFullParity('after undo mix -> inbox')
    expect(db.listThreads({ mailbox: 'drafts' }).map((t) => t.id)).toContain('acc-1|t-mix')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients' }).map((t) => t.id)).toContain(
      'acc-1|t-mix'
    )

    // 3. Move thread into custom subfolder Clients/VIP, then rename Clients -> Accounts
    db.moveThreads(['acc-1|t-sub'], 'custom', subFolder.name)
    assertFullParity('after move sub -> Clients/VIP')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients/VIP' }).map((t) => t.id)).toEqual([
      'acc-1|t-sub'
    ])

    db.renameFolderCascade(clientsFolder.id, 'Accounts', 'Accounts')
    assertFullParity('after rename Clients -> Accounts')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients', accountIds: ['acc-1'] })).toEqual([])
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients/VIP', accountIds: ['acc-1'] })).toEqual([])
    expect(
      db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Accounts', accountIds: ['acc-1'] }).map((t) => t.id)
    ).toEqual(['acc-1|t-arch', 'acc-1|t-mix'])
    expect(
      db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Accounts/VIP', accountIds: ['acc-1'] }).map((t) => t.id)
    ).toEqual(['acc-1|t-sub'])

    // 4. Delete custom folder (move-messages to trash) updates both denormalized cols and thread_labels
    db.deleteFolderCascade('acc-1|Accounts/VIP', { strategy: 'move-messages', moveMessagesToRole: 'trash' })
    assertFullParity('after deleteFolderCascade Accounts/VIP -> trash')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Accounts/VIP' })).toEqual([])
    expect(db.listThreads({ mailbox: 'trash' }).map((t) => t.id)).toContain('acc-1|t-sub')

    // 5. Delete custom folder (remove-label) strips label from thread_labels cleanly
    db.deleteFolderCascade(readingFolder.id, { strategy: 'remove-label' })
    assertFullParity('after deleteFolderCascade Reading remove-label')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Reading' })).toEqual([])

    // 6. updateLocalMessageLabelsByRemoteId + setThreadRead + setThreadStarred
    db.updateLocalMessageLabelsByRemoteId('acc-2', 'cust-1', {
      isRead: true,
      isStarred: true,
      isDraft: false,
      folderRole: 'custom',
      folderName: 'Partners',
      labels: ['Partners']
    })
    assertFullParity('after updateLocalMessageLabelsByRemoteId')
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Partners' }).map((t) => t.id)).toEqual([
      'acc-2|t-cust'
    ])
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients', accountIds: ['acc-2'] })).toEqual([])

    db.setThreadRead(['acc-3|t-three'], true)
    db.setThreadStarred(['acc-3|t-three'], false)
    assertFullParity('after setThreadRead + setThreadStarred')

    // 7. removeLocalMessages removes draft from mixed thread -> draft_at becomes NULL
    db.removeLocalMessages([{ id: 'acc-1|m-mix-3', thread_id: 'acc-1|t-mix' }])
    assertFullParity('after removeLocalMessages draft')
    expect(db.listThreads({ mailbox: 'drafts' }).map((t) => t.id)).not.toContain('acc-1|t-mix')

    // 8. reconcileFolderMessages removes inbox message -> thread updates cleanly
    db.reconcileFolderMessages('acc-2', 'inbox', [])
    assertFullParity('after reconcileFolderMessages')

    // 9. deleteThreadsPermanently and deleteAccount cascade thread_labels cleanly
    db.deleteThreadsPermanently(['acc-1|t-arch'])
    expect(raw.prepare("SELECT 1 FROM thread_labels WHERE thread_id = 'acc-1|t-arch'").all()).toEqual([])
    assertFullParity('after deleteThreadsPermanently')

    db.deleteAccount('acc-3')
    expect(raw.prepare("SELECT 1 FROM thread_labels WHERE thread_id LIKE 'acc-3|%'").all()).toEqual([])
    assertFullParity('after deleteAccount')
  })

  it('recomputes surviving threads when raw IMAP deleteMessagesByIdsWithFts removes a sent or draft message', () => {
    seedRichCorpus()
    // acc-1|t-mix has 3 messages: m-mix-1 (inbox), m-mix-2 (sent), m-mix-3 (draft)
    expect(db.listThreads({ mailbox: 'sent', accountIds: ['acc-1'] }).map((t) => t.id)).toContain('acc-1|t-mix')
    expect(db.listThreads({ mailbox: 'drafts', accountIds: ['acc-1'] }).map((t) => t.id)).toContain('acc-1|t-mix')

    // Raw IMAP delete removes the sent reply and draft, leaving m-mix-1 (inbox) alive
    deleteMessagesByIdsWithFts(db, ['acc-1|m-mix-2', 'acc-1|m-mix-3'], new Set(['acc-1|t-mix']))

    assertFullParity('after raw IMAP delete of sent+draft from surviving thread')
    expect(db.listThreads({ mailbox: 'sent', accountIds: ['acc-1'] }).map((t) => t.id)).not.toContain('acc-1|t-mix')
    expect(db.listThreads({ mailbox: 'drafts', accountIds: ['acc-1'] }).map((t) => t.id)).not.toContain('acc-1|t-mix')
    expect(db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1'] }).map((t) => t.id)).toContain('acc-1|t-mix')

    // Raw IMAP delete removes the final message -> thread and its thread_labels are deleted
    deleteMessagesByIdsWithFts(db, ['acc-1|m-mix-1'], new Set(['acc-1|t-mix']))
    expect(raw.prepare("SELECT 1 FROM threads WHERE id = 'acc-1|t-mix'").all()).toEqual([])
    expect(raw.prepare("SELECT 1 FROM thread_labels WHERE thread_id = 'acc-1|t-mix'").all()).toEqual([])
    assertFullParity('after raw IMAP delete of final message')
  })
})

describe('versioned backfill migration (migration:thread_denorm_v2) and read-only legacy fallback', () => {
  it('backfills existing databases cleanly on reopen (including non-ASCII capitalized folders) and falls back gracefully in readOnly mode before migration', () => {
    seedRichCorpus()
    // Seed threads in non-ASCII capitalized folders & labels (German, French, Cyrillic)
    store({
      id: 'acc-1|m-umlaut',
      accountId: 'acc-1',
      threadId: 'acc-1|t-umlaut',
      remoteId: 'umlaut-1',
      date: BASE + 91_000,
      folderRole: 'custom',
      folderName: 'Ärzte',
      labels: ['Ärzte']
    })
    store({
      id: 'acc-1|m-accent',
      accountId: 'acc-1',
      threadId: 'acc-1|t-accent',
      remoteId: 'accent-1',
      date: BASE + 92_000,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX', 'École']
    })
    store({
      id: 'acc-1|m-cyrillic',
      accountId: 'acc-1',
      threadId: 'acc-1|t-cyrillic',
      remoteId: 'cyrillic-1',
      date: BASE + 93_000,
      folderRole: 'custom',
      folderName: 'Работа',
      labels: ['Работа']
    })

    // Record expected results before simulating an unmigrated DB
    const expectedCounts = db.getMailboxCounts()
    const expectedInbox = db.listThreads({ mailbox: 'inbox' })
    const expectedSent = db.listThreads({ mailbox: 'sent' })
    const expectedDrafts = db.listThreads({ mailbox: 'drafts' })
    const expectedTrash = db.listThreads({ mailbox: 'trash' })
    const expectedClients = db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients' })
    const expectedUmlaut = db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Ärzte' })
    const expectedAccent = db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'École' })
    const expectedCyrillic = db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Работа' })

    expect(expectedUmlaut.map((t) => t.id)).toEqual(['acc-1|t-umlaut'])
    expect(expectedAccent.map((t) => t.id)).toEqual(['acc-1|t-accent'])
    expect(expectedCyrillic.map((t) => t.id)).toEqual(['acc-1|t-cyrillic'])

    // Strip the 7 new columns, thread_labels, indexes, and migration flag to simulate a pre-Plan-L-Step-2 DB
    for (const idx of [
      'idx_threads_folder_received',
      'idx_threads_account_folder_received',
      'idx_threads_trash_junk_received',
      'idx_threads_active_received',
      'idx_threads_sent_at',
      'idx_threads_draft_at',
      'idx_threads_starred_received',
      'idx_threads_subs_received',
      'idx_threads_counts_cover'
    ]) {
      raw.exec(`DROP INDEX IF EXISTS ${idx}`)
    }
    raw.exec('DROP TABLE thread_labels')
    for (const col of [
      'received_at',
      'received_at_all',
      'sent_at',
      'draft_at',
      'latest_external_from_json',
      'has_draft',
      'has_sent'
    ]) {
      raw.exec(`ALTER TABLE threads DROP COLUMN ${col}`)
    }
    raw.exec("DELETE FROM kv_settings WHERE key IN ('migration:thread_denorm_v1', 'migration:thread_denorm_v2')")
    db.close()

    // 1. Read-only connection (MCP server) against the unmigrated DB works cleanly via fallback
    const ro = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(ro.getMailboxCounts()).toEqual(expectedCounts)
      expect(ro.listThreads({ mailbox: 'inbox' })).toEqual(expectedInbox)
      expect(ro.listThreads({ mailbox: 'sent' })).toEqual(expectedSent)
      expect(ro.listThreads({ mailbox: 'drafts' })).toEqual(expectedDrafts)
      expect(ro.listThreads({ mailbox: 'trash' })).toEqual(expectedTrash)
      expect(ro.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients' })).toEqual(expectedClients)
      expect(ro.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Ärzte' })).toEqual(expectedUmlaut)
      expect(ro.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'École' })).toEqual(expectedAccent)
      expect(ro.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Работа' })).toEqual(expectedCyrillic)
    } finally {
      ro.close()
    }

    // 2. Reopening read-write runs migration:thread_denorm_v2 backfill and preserves Unicode folders + full parity
    db = new GlassmailDB(dir)
    raw = db.db
    expect(
      raw.prepare("SELECT value FROM kv_settings WHERE key = 'migration:thread_denorm_v2'").get()
    ).toEqual({ value: '1' })
    expect(db.getMailboxCounts()).toEqual(expectedCounts)
    expect(db.listThreads({ mailbox: 'inbox' })).toEqual(expectedInbox)
    expect(db.listThreads({ mailbox: 'sent' })).toEqual(expectedSent)
    expect(db.listThreads({ mailbox: 'drafts' })).toEqual(expectedDrafts)
    expect(db.listThreads({ mailbox: 'trash' })).toEqual(expectedTrash)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Clients' })).toEqual(expectedClients)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Ärzte' })).toEqual(expectedUmlaut)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'École' })).toEqual(expectedAccent)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Работа' })).toEqual(expectedCyrillic)

    // 3. Simulate a DB already migrated under v1 with SQLite ASCII-only LOWER() in thread_labels -> v2 refills it
    raw.exec("DELETE FROM thread_labels")
    raw.exec(
      "INSERT INTO thread_labels (label, received_at_all, thread_id) VALUES ('Ärzte', 1700000091000, 'acc-1|t-umlaut'), ('École', 1700000092000, 'acc-1|t-accent'), ('Работа', 1700000093000, 'acc-1|t-cyrillic')"
    )
    raw.exec("DELETE FROM kv_settings WHERE key = 'migration:thread_denorm_v2'")
    raw.exec("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:thread_denorm_v1', '1')")
    db.close()

    db = new GlassmailDB(dir)
    raw = db.db
    expect(raw.prepare("SELECT value FROM kv_settings WHERE key = 'migration:thread_denorm_v1'").get()).toBeUndefined()
    expect(raw.prepare("SELECT value FROM kv_settings WHERE key = 'migration:thread_denorm_v2'").get()).toEqual({
      value: '1'
    })
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Ärzte' })).toEqual(expectedUmlaut)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'École' })).toEqual(expectedAccent)
    expect(db.listThreads({ mailbox: 'custom' as MailboxId, folderName: 'Работа' })).toEqual(expectedCyrillic)
  })
})
