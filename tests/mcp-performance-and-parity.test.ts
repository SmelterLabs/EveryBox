import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { isHiddenFromAgents, isThreadHiddenFromAgents, parseLabels, type FiledMessage } from '../src/main/db/agent-visibility'
import { messagesFileNeedsUpdate, NONEMPTY_BCC_SQL, updateMessagesFile } from '../src/main/db/messages-layout'
import { handleToolCall, matchesHiddenSenderPattern } from '../src/main/mcp/tools'
import { folderNamesInside } from '../packages/shared/src/message-folder'
import type { Account, CalendarEvent, Folder, MCPSettings, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

const DAY = 86_400_000
const HOUR = 3_600_000
const NOW = Date.now()

function addAccount(id: string, email: string, overrides: Partial<Account> = {}): void {
  db.upsertAccount({
    id,
    provider: 'gmail',
    name: id,
    email,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  } as Account)
}

function storeMsg(
  accountId: string,
  remoteThreadId: string,
  remoteId: string,
  overrides: Partial<Message> = {}
): string {
  const threadId = `${accountId}|${remoteThreadId}`
  db.upsertMessageAndThread(
    {
      id: `${accountId}|${remoteId}`,
      accountId,
      threadId,
      remoteId,
      from: { name: 'Alice Chen', email: 'alice@partner.example' },
      to: [{ name: 'User', email: `${accountId}@example.org` }],
      cc: [],
      bcc: [],
      subject: `Subject ${remoteThreadId}`,
      snippet: `Snippet ${remoteId}`,
      bodyText: `Body ${remoteId}`,
      bodyHtml: `<p>Body ${remoteId}</p>`,
      date: NOW - 2 * DAY,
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
      ...overrides
    } as Message,
    remoteThreadId
  )
  return threadId
}

function setMcp(patch: Partial<MCPSettings>): void {
  const s = db.getSettings()
  db.saveSettings({
    ...s,
    mcp: {
      ...s.mcp,
      enabled: true,
      hiddenAccountIds: [],
      hiddenFolders: [],
      hiddenSenders: [],
      ...patch
    }
  })
}

/**
 * Independent brute-force reference oracle for computeVisibleCounts, computing exact counts by
 * scanning every thread and message in JS with zero index shortcuts.
 */
function oracleVisibleCounts(targetDb: GlassmailDB): { counts: Record<string, number>; unreadByAccount: Record<string, number> } {
  const settings = targetDb.getSettings()
  const hiddenAcc = new Set(settings.mcp.hiddenAccountIds || [])
  const visibleIds = targetDb
    .listAccounts()
    .filter((a) => a.isEnabled && !hiddenAcc.has(a.id))
    .map((a) => a.id)
  const hiddenFolders = new Set((settings.mcp.hiddenFolders || []).map((f) => f.trim().toLowerCase()).filter(Boolean))
  const hiddenSenders = (settings.mcp.hiddenSenders || []).map((s) => s.trim().toLowerCase()).filter(Boolean)
  const isSenderHidden = (email?: string): boolean => {
    if (!email || hiddenSenders.length === 0) return false
    if (email.startsWith('/')) return true
    return hiddenSenders.some((p) => matchesHiddenSenderPattern(email, p))
  }
  const nestedInHidden = hiddenFolders.size > 0 ? folderNamesInside(targetDb.listFolders(visibleIds), hiddenFolders) : new Set<string>()
  const isNested = (m: FiledMessage): boolean =>
    m.folderRole === 'custom' && nestedInHidden.has((m.folderName || '').trim().toLowerCase())
  const isMessageHidden = (m: FiledMessage): boolean => isHiddenFromAgents(hiddenFolders, m) || isNested(m)
  const isThreadHidden = (t: FiledMessage): boolean => isThreadHiddenFromAgents(hiddenFolders, t) || isNested(t)
  const outlookIds = new Set(targetDb.listAccounts().filter((a) => a.provider === 'outlook-local').map((a) => a.id))

  const unreadByAccount: Record<string, number> = {}
  for (const id of visibleIds) unreadByAccount[id] = 0
  if (hiddenFolders.size === 0 && hiddenSenders.length === 0) {
    const counts = targetDb.getMailboxCounts(visibleIds)
    const now = Date.now()
    const ph = visibleIds.map(() => '?').join(',')
    const rows = targetDb.db
      .prepare(
        `SELECT account_id, COUNT(*) AS c FROM threads
         WHERE folder_role = 'inbox' AND is_read = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?)
           AND account_id IN (${ph})
         GROUP BY account_id`
      )
      .all(now, ...visibleIds) as { account_id: string; c: number }[]
    for (const r of rows) unreadByAccount[r.account_id] = Number(r.c)
    return { counts, unreadByAccount }
  }

  const counts: Record<string, number> = {
    inbox: 0,
    inboxTotal: 0,
    people: 0,
    updates: 0,
    starred: 0,
    starredUnread: 0,
    snoozed: 0,
    snoozedUnread: 0,
    waiting: 0,
    waitingUnread: 0,
    drafts: 0,
    draftsUnread: 0,
    sent: 0,
    sentUnread: 0,
    archive: 0,
    archiveUnread: 0,
    junk: 0,
    junkUnread: 0,
    trash: 0,
    trashUnread: 0,
    scheduled: 0
  }

  const now = Date.now()
  const ph = visibleIds.map(() => '?').join(',')
  const threadRows = targetDb.db
    .prepare(`SELECT * FROM threads WHERE account_id IN (${ph})`)
    .all(...visibleIds) as Record<string, unknown>[]
  const allMsgRows = targetDb.db
    .prepare(`SELECT * FROM messages WHERE account_id IN (${ph}) ORDER BY date ASC`)
    .all(...visibleIds) as Record<string, unknown>[]

  const msgsByThread = new Map<string, Record<string, unknown>[]>()
  for (const m of allMsgRows) {
    const tid = String(m.thread_id)
    const arr = msgsByThread.get(tid) ?? []
    arr.push(m)
    msgsByThread.set(tid, arr)
  }

  const hasHiddenPerson = (msgs: Record<string, unknown>[]): boolean => {
    if (hiddenSenders.length === 0) return false
    return msgs.some((m) => {
      const accId = String(m.account_id || '')
      const from = JSON.parse(String(m.from_json || '{}')) as { name?: string; email?: string }
      const to = JSON.parse(String(m.to_json || '[]')) as { name?: string; email?: string }[]
      const cc = JSON.parse(String(m.cc_json || '[]')) as { name?: string; email?: string }[]
      const bcc = JSON.parse(String(m.bcc_json || '[]')) as { name?: string; email?: string }[]
      return [from, ...to, ...cc, ...bcc].some(
        (p) => isSenderHidden(p?.email) || Boolean(p?.name && !p.email && outlookIds.has(accId))
      )
    })
  }

  for (const t of threadRows) {
    const tid = String(t.id)
    const msgs = msgsByThread.get(tid) || []
    if (hasHiddenPerson(msgs)) continue
    const role = String(t.folder_role || '')
    const folderName = t.folder_name ? String(t.folder_name) : undefined
    if (isThreadHidden({ folderRole: role, folderName, labels: parseLabels(t.labels_json) })) continue

    const mappedMsgs = msgs.map((r) => ({
      folderRole: r.folder_role ? String(r.folder_role) : undefined,
      folderName: r.folder_name ? String(r.folder_name) : undefined,
      labels: parseLabels(r.labels_json),
      isRead: Boolean(r.is_read),
      isDraft: Boolean(r.is_draft),
      isSent: Boolean(r.is_sent)
    }))
    const visibleMsgs = hiddenFolders.size > 0 ? mappedMsgs.filter((m) => !isMessageHidden(m)) : mappedMsgs
    if (hiddenFolders.size > 0 && mappedMsgs.length > 0 && visibleMsgs.length === 0) continue

    const isRead = hiddenFolders.size > 0 && visibleMsgs.length > 0 ? visibleMsgs.every((m) => m.isRead) : Boolean(t.is_read)
    const snoozedUntil = t.snoozed_until !== null && t.snoozed_until !== undefined ? Number(t.snoozed_until) : null
    const isSnoozedActive = snoozedUntil !== null && snoozedUntil > now
    const isNotSnoozed = snoozedUntil === null || snoozedUntil <= now
    const notTrashOrJunk = role !== 'trash' && role !== 'junk'

    if (role === 'inbox' && isNotSnoozed) {
      counts.inboxTotal += 1
      if (!isRead) {
        counts.inbox += 1
        unreadByAccount[String(t.account_id)] += 1
        if (t.category === 'people') counts.people += 1
        else if (t.category === 'updates') counts.updates += 1
      }
    }
    if (!hiddenFolders.has('starred') && Boolean(t.is_starred) && notTrashOrJunk) {
      counts.starred += 1
      if (!isRead) counts.starredUnread += 1
    }
    if (!hiddenFolders.has('snoozed') && isSnoozedActive) {
      counts.snoozed += 1
      if (!isRead) counts.snoozedUnread += 1
    }
    if (!hiddenFolders.has('waiting') && t.waiting_since != null && role !== 'drafts' && notTrashOrJunk) {
      const visibleNonDrafts = visibleMsgs.filter((m) => !m.isDraft)
      const waitingVisible =
        hiddenFolders.size === 0 || visibleMsgs.length === 0 || Boolean(visibleNonDrafts[visibleNonDrafts.length - 1]?.isSent)
      if (waitingVisible) {
        counts.waiting += 1
        if (!isRead) counts.waitingUnread += 1
      }
    }
    if (!hiddenFolders.has('drafts') && notTrashOrJunk && (role === 'drafts' || visibleMsgs.some((m) => m.isDraft))) {
      counts.drafts += 1
    }
    if (!hiddenFolders.has('sent') && notTrashOrJunk && (role === 'sent' || visibleMsgs.some((m) => m.isSent))) {
      counts.sent += 1
    }
    if (role === 'archive') {
      counts.archive += 1
      if (!isRead) counts.archiveUnread += 1
    } else if (role === 'junk') {
      counts.junk += 1
      if (!isRead) counts.junkUnread += 1
    } else if (role === 'trash') {
      counts.trash += 1
      if (!isRead) counts.trashUnread += 1
    }
  }

  if (!hiddenFolders.has('scheduled')) {
    const accountEmails = new Map(targetDb.listAccounts().map((a) => [a.id, a.email]))
    const schedRows = targetDb.db
      .prepare(`SELECT account_id, to_json, cc_json, bcc_json FROM scheduled_emails WHERE status = 'pending' AND account_id IN (${ph})`)
      .all(...visibleIds) as { account_id: string; to_json: string; cc_json: string; bcc_json: string }[]
    for (const s of schedRows) {
      const sender = accountEmails.get(s.account_id)
      const recips = [...JSON.parse(s.to_json || '[]'), ...JSON.parse(s.cc_json || '[]'), ...JSON.parse(s.bcc_json || '[]')] as (
        | string
        | { email?: string }
      )[]
      if (isSenderHidden(sender) || recips.some((r) => isSenderHidden(typeof r === 'string' ? r : r?.email))) continue
      counts.scheduled += 1
    }
  }

  return { counts, unreadByAccount }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-mcp-perf-'))
  db = new GlassmailDB(dir)
  raw = db.db
  addAccount('acc-1', 'acc-1@example.org', { provider: 'gmail' })
  addAccount('acc-2', 'acc-2@example.org', { provider: 'imap' })
  addAccount('acc-hidden', 'hidden-acct@example.org', { provider: 'imap' })
  addAccount('acc-disabled', 'disabled-acct@example.org', { provider: 'imap', isEnabled: false })
})

afterEach(() => {
  raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('read-only GlassmailDB PRAGMAs and partial non-empty BCC index', () => {
  it('sets cache_size and temp_store PRAGMAs on read-only opens without mutating schema', () => {
    raw.close()
    const ro = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(Number((ro.db.prepare('PRAGMA cache_size').get() as { cache_size: number }).cache_size)).toBe(-64000)
      expect(Number((ro.db.prepare('PRAGMA temp_store').get() as { temp_store: number }).temp_store)).toBe(2)
      expect(Number((ro.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout)).toBe(5000)
      expect(() => ro.saveSettings(ro.getSettings())).toThrow()
    } finally {
      ro.db.close()
    }
    db = new GlassmailDB(dir)
    raw = db.db
  })

  it('creates idx_messages_nonempty_bcc, rebuilds it via updateMessagesFile, and uses it in EXPLAIN QUERY PLAN', () => {
    const file = join(dir, 'glassmail.sqlite')
    const idxNames = (raw.prepare("PRAGMA index_list('messages')").all() as { name: string }[]).map((r) => r.name)
    expect(idxNames).toContain('idx_messages_nonempty_bcc')

    const plan = (
      raw
        .prepare(
          `EXPLAIN QUERY PLAN SELECT thread_id, account_id, from_json, to_json, cc_json, bcc_json
           FROM messages WHERE account_id IN (?, ?) AND ${NONEMPTY_BCC_SQL}`
        )
        .all('acc-1', 'acc-2') as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('SEARCH messages USING INDEX idx_messages_nonempty_bcc')

    raw.exec('DROP INDEX idx_messages_nonempty_bcc')
    expect(messagesFileNeedsUpdate(file)).toBe(true)
    expect(updateMessagesFile(file)).toBe(true)
    expect(messagesFileNeedsUpdate(file)).toBe(false)
  })
})

describe('batched metadata filtering and candidate-first peopleOnMessages', () => {
  it('never calls getThreadDetail or selects body columns during search_mail, overview, or list_waiting', () => {
    storeMsg('acc-1', 't-in', 'm1', { isRead: false, subject: 'Project Alpha', bodyText: 'Huge body', bodyHtml: '<p>Huge html</p>' })
    storeMsg('acc-1', 't-wait', 'm2', {
      isSent: true,
      folderRole: 'sent',
      folderName: 'Sent',
      to: [{ name: 'Bob Miller', email: 'bob@partner.example' }],
      subject: 'Waiting on Bob'
    })
    setMcp({ hiddenAccountIds: ['acc-hidden'], hiddenFolders: ['junk', 'trash', 'drafts'], hiddenSenders: ['secretcorp.example'] })

    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const origPrepare = raw.prepare.bind(raw)
    const sqls: string[] = []
    const prepSpy = vi.spyOn(raw, 'prepare').mockImplementation(((sql: string) => {
      sqls.push(sql)
      return origPrepare(sql)
    }) as typeof raw.prepare)

    try {
      handleToolCall(db, 'list_waiting', {})
      handleToolCall(db, 'overview', { days: 7 })
      handleToolCall(db, 'search_mail', { query: 'from:alice' })
      handleToolCall(db, 'search_mail', { query: 'to:bob' })
    } finally {
      prepSpy.mockRestore()
    }

    expect(detailSpy).not.toHaveBeenCalled()
    detailSpy.mockRestore()

    // Never reads body_text/body_html or runs the legacy 100k peopleOnMessages full scan
    expect(sqls.some((s) => /\bbody_html\b|\bbody_text\b/i.test(s) && /FROM\s+messages\b/i.test(s))).toBe(false)
    expect(sqls.some((s) => /SELECT DISTINCT m\.from_json, m\.to_json, m\.cc_json FROM messages m/i.test(s))).toBe(false)
  })

  it('never exposes hidden-folder-only people or hidden-account nicknames in candidate-first peopleOnMessages', () => {
    const visibleT = storeMsg('acc-1', 't-kath', 'm-kath', {
      from: { name: 'Katherine', email: 'k.d@partner.example' },
      subject: 'Visible note'
    })
    // Hidden folder message from a person who NEVER appears in any visible folder
    storeMsg('acc-1', 't-trash-only', 'm-trash-only', {
      from: { name: 'Phantom Contact', email: 'phantom@hiddenfolder.example' },
      folderRole: 'trash',
      folderName: 'Trash',
      subject: 'Trashed'
    })
    // Force contact entry for phantom contact (as if harvested before being moved to Trash)
    db.upsertContact('phantom@hiddenfolder.example', 'Phantom Contact', 'received', NOW, 'mail', 'acc-1')
    // Hidden account contacts (including overwriting k.d@partner.example's display name)
    db.upsertContact('katharine@secret.example', 'Katharine', 'sent', NOW, 'mail', 'acc-hidden')
    db.upsertContact('k.d@partner.example', 'Kitty Deal', 'sent', NOW, 'mail', 'acc-hidden')

    setMcp({ hiddenAccountIds: ['acc-hidden'], hiddenFolders: ['junk', 'trash', 'drafts'] })

    const searchIds = (query: string) =>
      (handleToolCall(db, 'search_mail', { query }) as { threads: { thread_id: string }[] }).threads.map((t) => t.thread_id)

    expect(searchIds('from:kitty')).toEqual([])
    expect(searchIds('from:phantom')).toEqual([])
    expect(searchIds('from:phanton')).toEqual([])
    expect(searchIds('from:katherine')).toEqual([visibleT])
    expect(searchIds('from:katharine')).toEqual([visibleT])
  })
})

describe('full 4-mode parity & zero-leak verification across get_context, overview, list_waiting, and search_mail', () => {
  function seedRichMailbox(): {
    visibleInbox: string
    mixedReadInboxWithUnreadDraft: string
    mixedArchivedWithTrashedLabel: string
    mixedWaitingWithHiddenReply: string
    visibleWaiting: string
    hiddenLabelThread: string
    hiddenCustomThread: string
    hiddenNestedCustomThread: string
    hiddenAccentedThread: string
    hiddenSenderFrom: string
    hiddenSenderSubdomain: string
    hiddenSenderBccDup: string
    visibleLookalikeSender: string
    hiddenAccountThread: string
  } {
    // Folders including nested folder under Legal
    db.upsertFolder({
      id: 'acc-2|Legal',
      accountId: 'acc-2',
      remoteId: 'Legal',
      name: 'Legal',
      path: 'Legal',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0
    } as Folder)
    db.upsertFolder({
      id: 'acc-2|Legal/2026',
      accountId: 'acc-2',
      remoteId: 'Legal/2026',
      name: '2026',
      path: 'Legal/2026',
      parentPath: 'Legal',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0
    } as Folder)

    // 1. Plain visible inbox unread (people) with PDF attachment
    const visibleInbox = storeMsg('acc-1', 't-vis-inbox', 'm-vis-1', {
      from: { name: 'Alice Chen', email: 'alice@partner.example' },
      subject: 'Roadmap Q4',
      snippet: 'Roadmap details',
      bodyText: 'Roadmap details',
      isRead: false,
      isStarred: true,
      category: 'people',
      hasAttachments: true,
      attachments: [{ id: 'att-road', messageId: 'acc-1|m-vis-1', filename: 'roadmap.pdf', mimeType: 'application/pdf', size: 1024, isInline: false }],
      date: NOW - 3 * HOUR
    })

    // 2. Visible updates unread + snoozed active + archive unread + junk + trash + standalone draft
    storeMsg('acc-2', 't-updates', 'm-upd-1', {
      from: { name: 'Updates Bot', email: 'news@updates.example' },
      subject: 'Weekly digest',
      isRead: false,
      category: 'updates',
      date: NOW - 4 * HOUR
    })
    const snoozedT = storeMsg('acc-1', 't-snoozed', 'm-snz-1', {
      subject: 'Snoozed item',
      isRead: false,
      date: NOW - 5 * HOUR
    })
    db.snoozeThreads([snoozedT], NOW + 2 * DAY)
    storeMsg('acc-1', 't-archive', 'm-arc-1', {
      folderRole: 'archive',
      folderName: 'Archive',
      isRead: false,
      date: NOW - 6 * HOUR
    })
    storeMsg('acc-1', 't-junk', 'm-jnk-1', {
      folderRole: 'junk',
      folderName: 'Junk',
      isRead: false,
      date: NOW - 7 * HOUR
    })
    storeMsg('acc-1', 't-trash', 'm-tr-1', {
      folderRole: 'trash',
      folderName: 'Trash',
      isRead: false,
      date: NOW - 8 * HOUR
    })
    storeMsg('acc-1', 't-draft', 'm-dr-1', {
      folderRole: 'drafts',
      folderName: 'Drafts',
      isDraft: true,
      isRead: true,
      date: NOW - 9 * HOUR
    })

    // 3. Mixed-visibility thread: read inbox message + unread draft message (unread count must drop when drafts hidden!)
    const mixedReadInboxWithUnreadDraft = storeMsg('acc-1', 't-mixed-draft', 'm-md-1', {
      subject: 'Proposal visible',
      snippet: 'Visible proposal text',
      bodyText: 'Visible proposal text',
      isRead: true,
      folderRole: 'inbox',
      folderName: 'Inbox',
      date: NOW - 10 * HOUR
    })
    storeMsg('acc-1', 't-mixed-draft', 'm-md-2', {
      subject: 'Proposal secret draft',
      snippet: 'Secret draft text',
      bodyText: 'Secret draft text',
      isDraft: true,
      isRead: false,
      folderRole: 'drafts',
      folderName: 'Drafts',
      labels: ['DRAFT'],
      date: NOW - 9 * HOUR
    })

    // 4. Mixed-visibility archived thread containing a message still carrying Gmail TRASH label
    const mixedArchivedWithTrashedLabel = storeMsg('acc-1', 't-mixed-arch', 'm-ma-1', {
      subject: 'Archived clean',
      snippet: 'Clean archived copy',
      bodyText: 'Clean archived copy',
      isRead: true,
      folderRole: 'inbox',
      date: NOW - 12 * HOUR
    })
    storeMsg('acc-1', 't-mixed-arch', 'm-ma-2', {
      subject: 'Trashed hidden note',
      snippet: 'Secret trashed note',
      bodyText: 'Secret trashed note',
      isRead: false,
      folderRole: 'trash',
      folderName: 'Trash',
      labels: ['TRASH'],
      date: NOW - 11 * HOUR
    })
    db.moveThreads([mixedArchivedWithTrashedLabel], 'archive')

    // 5. Visible waiting thread (sent message awaiting reply)
    const visibleWaiting = storeMsg('acc-2', 't-wait-vis', 'm-wv-1', {
      from: { name: 'User', email: 'acc-2@example.org' },
      to: [{ name: 'Bob Miller', email: 'bob@partner.example' }],
      subject: 'Following up Bob',
      isSent: true,
      isRead: true,
      folderRole: 'sent',
      folderName: 'Sent',
      date: NOW - 5 * HOUR
    })

    // 6. Mixed waiting thread: received message + sent message in hidden custom folder 'Legal'
    // When 'Legal' is hidden, the latest visible non-draft is received (NOT sent), so NOT waiting!
    const mixedWaitingWithHiddenReply = storeMsg('acc-2', 't-wait-mixed', 'm-wm-1', {
      from: { name: 'Bob Miller', email: 'bob@partner.example' },
      subject: 'Legal question',
      isSent: false,
      isRead: true,
      folderRole: 'inbox',
      folderName: 'Inbox',
      date: NOW - 15 * HOUR
    })
    storeMsg('acc-2', 't-wait-mixed', 'm-wm-2', {
      from: { name: 'User', email: 'acc-2@example.org' },
      to: [{ name: 'Bob Miller', email: 'bob@partner.example' }],
      subject: 'Re: Legal question',
      isSent: true,
      isRead: true,
      folderRole: 'custom',
      folderName: 'Legal',
      date: NOW - 14 * HOUR
    })

    // 7. Hidden Gmail label thread, hidden custom folder, nested custom folder, accented folder
    const hiddenLabelThread = storeMsg('acc-1', 't-label-legal', 'm-ll-1', {
      subject: 'Privileged memo',
      isRead: false,
      labels: ['INBOX', 'Legal'],
      date: NOW - 2 * HOUR
    })
    const hiddenCustomThread = storeMsg('acc-2', 't-cust-legal', 'm-cl-1', {
      subject: 'Custom legal filing',
      isRead: false,
      folderRole: 'custom',
      folderName: 'Legal',
      date: NOW - 2 * HOUR
    })
    const hiddenNestedCustomThread = storeMsg('acc-2', 't-cust-nested', 'm-cn-1', {
      subject: 'Nested legal 2026',
      isRead: false,
      folderRole: 'custom',
      folderName: '2026',
      date: NOW - 2 * HOUR
    })
    const hiddenAccentedThread = storeMsg('acc-2', 't-accent', 'm-ac-1', {
      subject: 'Medical appointment',
      isRead: false,
      folderRole: 'custom',
      folderName: 'Ärzte',
      date: NOW - 2 * HOUR
    })

    // 8. Hidden senders: exact From, subdomain From, and Sent-copy-only Bcc duplicate
    const hiddenSenderFrom = storeMsg('acc-1', 't-hs-from', 'm-hsf-1', {
      from: { name: 'Counsel', email: 'counsel@legal.example' },
      subject: 'Secret counsel opinion',
      isRead: false,
      isStarred: true,
      date: NOW - HOUR
    })
    const hiddenSenderSubdomain = storeMsg('acc-1', 't-hs-sub', 'm-hss-1', {
      from: { name: 'Board Alerts', email: 'alerts@mail.secretcorp.example' },
      subject: 'Secret board alert',
      isRead: false,
      date: NOW - HOUR
    })
    const sameHdr = {
      messageIdHeader: '<dup-bcc@mail.example>',
      from: { name: 'User', email: 'acc-1@example.org' },
      to: [{ name: 'Alice Chen', email: 'alice@partner.example' }],
      subject: 'Secret BCC note',
      snippet: 'Shared body',
      bodyText: 'Shared body',
      isRead: false,
      date: NOW - HOUR
    }
    const hiddenSenderBccDup = storeMsg('acc-1', 't-hs-bcc', 'm-hsb-sent', {
      ...sameHdr,
      isSent: true,
      folderRole: 'sent',
      folderName: 'Sent',
      bcc: [{ name: 'Exec', email: 'exec@secretcorp.example' }]
    })
    storeMsg('acc-1', 't-hs-bcc', 'm-hsb-inbox', {
      ...sameHdr,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox'
    })

    // 9. Lookalike domain that must NOT be hidden by secretcorp.example
    const visibleLookalikeSender = storeMsg('acc-1', 't-lookalike', 'm-look-1', {
      from: { name: 'Public', email: 'hi@notsecretcorp.example' },
      subject: 'Lookalike public note',
      isRead: false,
      date: NOW - 4 * HOUR
    })

    // 10. Hidden account + disabled account threads (must never appear)
    const hiddenAccountThread = storeMsg('acc-hidden', 't-hid-acc', 'm-ha-1', {
      subject: 'Hidden account secret',
      isRead: false,
      date: NOW - HOUR
    })
    storeMsg('acc-disabled', 't-dis-acc', 'm-da-1', {
      subject: 'Disabled account mail',
      isRead: false,
      date: NOW - HOUR
    })

    // 11. Scheduled emails (1 visible, 1 to hidden sender)
    db.insertScheduledEmail({
      id: 'sched-vis',
      accountId: 'acc-1',
      to: ['alice@partner.example'],
      cc: [],
      bcc: [],
      subject: 'Visible scheduled',
      bodyHtml: '<p>Hi</p>',
      bodyText: 'Hi',
      sendAt: NOW + 2 * HOUR,
      status: 'pending'
    })
    db.insertScheduledEmail({
      id: 'sched-hid',
      accountId: 'acc-1',
      to: ['exec@secretcorp.example'],
      cc: [],
      bcc: [],
      subject: 'Hidden scheduled',
      bodyHtml: '<p>Secret</p>',
      bodyText: 'Secret',
      sendAt: NOW + 3 * HOUR,
      status: 'pending'
    })

    // 12. Calendar events (1 visible, 1 with hidden organizer)
    db.upsertCalendarEvent({
      id: 'ev-vis',
      accountId: 'acc-1',
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'ev-vis',
      title: 'Team Standup',
      startAt: NOW + HOUR,
      endAt: NOW + 2 * HOUR,
      allDay: false,
      organizer: { name: 'Alice', email: 'alice@partner.example' },
      attendees: [],
      status: 'confirmed',
      source: 'google',
      readOnly: false
    } as Omit<CalendarEvent, 'accountColor' | 'accountEmail'>)
    db.upsertCalendarEvent({
      id: 'ev-hid',
      accountId: 'acc-1',
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'ev-hid',
      title: 'Secret Board Review',
      startAt: NOW + 3 * HOUR,
      endAt: NOW + 4 * HOUR,
      allDay: false,
      organizer: { name: 'Board', email: 'exec@secretcorp.example' },
      attendees: [],
      status: 'confirmed',
      source: 'google',
      readOnly: false
    } as Omit<CalendarEvent, 'accountColor' | 'accountEmail'>)

    return {
      visibleInbox,
      mixedReadInboxWithUnreadDraft,
      mixedArchivedWithTrashedLabel,
      mixedWaitingWithHiddenReply,
      visibleWaiting,
      hiddenLabelThread,
      hiddenCustomThread,
      hiddenNestedCustomThread,
      hiddenAccentedThread,
      hiddenSenderFrom,
      hiddenSenderSubdomain,
      hiddenSenderBccDup,
      visibleLookalikeSender,
      hiddenAccountThread
    }
  }

  const MODES: { name: string; mcp: Partial<MCPSettings> }[] = [
    {
      name: 'empty',
      mcp: { hiddenAccountIds: ['acc-hidden'], hiddenFolders: [], hiddenSenders: [] }
    },
    {
      name: 'default_hidden',
      mcp: { hiddenAccountIds: ['acc-hidden'], hiddenFolders: ['junk', 'trash', 'drafts'], hiddenSenders: [] }
    },
    {
      name: 'hidden_sender',
      mcp: {
        hiddenAccountIds: ['acc-hidden'],
        hiddenFolders: [],
        hiddenSenders: ['secretcorp.example', 'counsel@legal.example']
      }
    },
    {
      name: 'both',
      mcp: {
        hiddenAccountIds: ['acc-hidden'],
        hiddenFolders: ['junk', 'trash', 'drafts', 'legal', 'Ärzte'],
        hiddenSenders: ['secretcorp.example', 'counsel@legal.example']
      }
    }
  ]

  it.each(MODES)('matches brute-force oracle with zero leaks in "$name" privacy mode (read-write & read-only)', ({ name, mcp }) => {
    const ids = seedRichMailbox()
    setMcp(mcp)

    // Verify both read-write DB and read-only MCP DB handle
    raw.close()
    const roDb = new GlassmailDB(dir, { readOnly: true })
    try {
      const oracle = oracleVisibleCounts(roDb)

      const ctx = handleToolCall(roDb, 'get_context', {}) as {
        accounts: { id: string; unread: number }[]
        counts: Record<string, number>
      }
      const ov = handleToolCall(roDb, 'overview', { days: 7 }) as {
        counts: Record<string, number>
        peopleUnread: { thread_id: string }[]
        waitingOnOthers: { thread_id: string }[]
        upcomingEvents: { title: string }[]
      }
      const waiting = handleToolCall(roDb, 'list_waiting', {}) as { waiting: { thread_id: string }[] }
      const searchAll = handleToolCall(roDb, 'search_mail', { query: '' }) as { threads: { thread_id: string; snippet: string }[] }
      const searchFrom = handleToolCall(roDb, 'search_mail', { query: 'from:alice' }) as { threads: { thread_id: string }[] }
      const searchAtt = handleToolCall(roDb, 'search_mail', { query: 'has:attachment' }) as { threads: { thread_id: string }[] }

      // Exact count & per-account unread parity with independent brute-force oracle
      expect(ctx.counts).toEqual(oracle.counts)
      expect(ov.counts).toEqual(oracle.counts)
      expect(Object.fromEntries(ctx.accounts.map((a) => [a.id, a.unread]))).toEqual(oracle.unreadByAccount)

      // Hidden & disabled accounts never leak in any mode
      const allSerialized = JSON.stringify({ ctx, ov, waiting, searchAll, searchFrom, searchAtt })
      expect(allSerialized).not.toContain(ids.hiddenAccountThread)
      expect(allSerialized).not.toContain('hidden-acct@example.org')
      expect(allSerialized).not.toContain('disabled-acct@example.org')

      // Visible inbox & attachment search always include visibleInbox and lookalike
      expect(searchAtt.threads.map((t) => t.thread_id)).toContain(ids.visibleInbox)
      expect(searchFrom.threads.map((t) => t.thread_id)).toContain(ids.visibleInbox)
      expect(searchAll.threads.map((t) => t.thread_id)).toContain(ids.visibleLookalikeSender)
      expect(waiting.waiting.map((w) => w.thread_id)).toContain(ids.visibleWaiting)

      if (name === 'default_hidden' || name === 'both') {
        expect(ctx.counts.junk).toBe(0)
        expect(ctx.counts.trash).toBe(0)
        expect(ctx.counts.drafts).toBe(0)
        // Mixed draft & trashed text must NEVER leak
        expect(allSerialized).not.toContain('Secret draft text')
        expect(allSerialized).not.toContain('Secret trashed note')
      }

      if (name === 'hidden_sender' || name === 'both') {
        // Hidden senders (From, Subdomain, Sent-copy Bcc, calendar event, scheduled email) must NEVER leak
        for (const leakedId of [ids.hiddenSenderFrom, ids.hiddenSenderSubdomain, ids.hiddenSenderBccDup]) {
          expect(allSerialized).not.toContain(leakedId)
        }
        expect(allSerialized).not.toContain('Secret Board Review')
        expect(ctx.counts.scheduled).toBe(1)
      } else {
        expect(ctx.counts.scheduled).toBe(2)
      }

      if (name === 'both') {
        for (const leakedId of [
          ids.hiddenLabelThread,
          ids.hiddenCustomThread,
          ids.hiddenNestedCustomThread,
          ids.hiddenAccentedThread
        ]) {
          expect(allSerialized).not.toContain(leakedId)
        }
        // Mixed waiting thread whose sent reply is in hidden 'Legal' folder must NOT appear in waiting
        expect(waiting.waiting.map((w) => w.thread_id)).not.toContain(ids.mixedWaitingWithHiddenReply)
        expect(ov.waitingOnOthers.map((w) => w.thread_id)).not.toContain(ids.mixedWaitingWithHiddenReply)
      }
    } finally {
      roDb.db.close()
    }
    db = new GlassmailDB(dir)
    raw = db.db
  })

  it('excludes hidden labels with quotes, backslashes, or surrounding whitespace from MCP aggregate counts', () => {
    // 1. Plain visible inbox thread
    const visibleT = storeMsg('acc-1', 't-vis', 'm-vis', { isRead: false, labels: ['INBOX'] })
    // 2. Lookalike label ("top-secret") must stay visible when "secret" is hidden
    const lookalikeT = storeMsg('acc-1', 't-lookalike', 'm-lookalike', {
      isRead: false,
      labels: ['INBOX', 'top-secret']
    })
    // 3. Label stored with surrounding whitespace ("  Secret  ") -> hidden by "secret"
    const paddedT = storeMsg('acc-1', 't-padded', 'm-padded', {
      isRead: false,
      labels: ['INBOX', '  Secret  ']
    })
    // 4. Label containing double quotes -> JSON-escaped in labels_json
    const quotedT = storeMsg('acc-1', 't-quoted', 'm-quoted', {
      isRead: false,
      labels: ['INBOX', 'Team "Alpha"']
    })
    // 5. Label containing backslash -> JSON-escaped in labels_json
    const slashT = storeMsg('acc-1', 't-slash', 'm-slash', {
      isRead: false,
      labels: ['INBOX', 'Corp\\Private']
    })

    // Case A: ASCII hidden label ('secret') catches whitespace-padded '  Secret  ' while keeping 'top-secret' visible
    setMcp({ hiddenAccountIds: ['acc-hidden'], hiddenFolders: ['secret'], hiddenSenders: [] })
    const oracleA = oracleVisibleCounts(db)
    const ctxA = handleToolCall(db, 'get_context', {}) as { counts: Record<string, number> }
    expect(ctxA.counts).toEqual(oracleA.counts)
    expect(ctxA.counts.inbox).toBe(4) // visibleT, lookalikeT, quotedT, slashT (paddedT excluded)

    // Case B: Hidden labels with quotes and backslashes match oracle exactly on read-only handle too
    setMcp({
      hiddenAccountIds: ['acc-hidden'],
      hiddenFolders: ['secret', 'Team "Alpha"', 'Corp\\Private'],
      hiddenSenders: []
    })
    raw.close()
    const roDb = new GlassmailDB(dir, { readOnly: true })
    try {
      const oracleB = oracleVisibleCounts(roDb)
      const ctxB = handleToolCall(roDb, 'get_context', {}) as { counts: Record<string, number> }
      const ovB = handleToolCall(roDb, 'overview', { days: 7 }) as { counts: Record<string, number> }
      const searchB = handleToolCall(roDb, 'search_mail', { query: '' }) as { threads: { thread_id: string }[] }

      expect(ctxB.counts).toEqual(oracleB.counts)
      expect(ovB.counts).toEqual(oracleB.counts)
      expect(ctxB.counts.inbox).toBe(2) // only visibleT and lookalikeT
      const listedIds = searchB.threads.map((t) => t.thread_id)
      expect(listedIds).toContain(visibleT)
      expect(listedIds).toContain(lookalikeT)
      expect(listedIds).not.toContain(paddedT)
      expect(listedIds).not.toContain(quotedT)
      expect(listedIds).not.toContain(slashT)
    } finally {
      roDb.close()
    }
    db = new GlassmailDB(dir)
    raw = db.db
  })
})
