import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB, PENDING_ACCOUNT_DELETION_KEY } from '../src/main/db/database'
import { runWalCheckpointInWorker } from '../src/main/db/wal-checkpoint'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { Account, Folder, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB

function makeAccount(id: string, provider: Account['provider'] = 'imap', email = `${id}@example.com`): Account {
  return {
    id,
    provider,
    name: `Account ${id}`,
    email,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  }
}

function makeMessage(opts: {
  accountId: string
  remoteId: string
  remoteThreadId?: string
  folderRole: Folder['role']
  folderName?: string
  fromEmail?: string
  subject?: string
  bodyText?: string
  date?: number
}): Message {
  const remoteThreadId = opts.remoteThreadId ?? opts.remoteId
  const threadId = `${opts.accountId}|${remoteThreadId}`
  const body = opts.bodyText ?? `Body for ${opts.remoteId}`
  return {
    id: `${opts.accountId}:${opts.remoteId}`,
    accountId: opts.accountId,
    threadId,
    remoteId: opts.remoteId,
    from: { name: 'Sender', email: opts.fromEmail ?? 'sender@example.org' },
    to: [{ name: 'User', email: `${opts.accountId}@example.com` }],
    cc: [],
    bcc: [],
    subject: opts.subject ?? `Subject ${opts.remoteId}`,
    snippet: body.slice(0, 80),
    bodyText: body,
    bodyHtml: `<p>${body}</p>`,
    date: opts.date ?? 1_700_000_000_000,
    isRead: true,
    isStarred: false,
    isDraft: opts.folderRole === 'drafts',
    isSent: opts.folderRole === 'sent',
    folderRole: opts.folderRole,
    folderName: opts.folderName ?? (opts.folderRole === 'trash' ? 'Trash' : 'Inbox'),
    labels: [],
    category: 'primary',
    hasAttachments: false,
    attachments: []
  }
}

function assertDbAndFtsHealthy(database: GlassmailDB): void {
  const qc = database.db.prepare('PRAGMA quick_check').all() as { quick_check: string }[]
  expect(qc.map((r) => r.quick_check)).toEqual(['ok'])
  // FTS5 built-in integrity check throws if index is out of sync or corrupted
  expect(() => database.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')")).not.toThrow()
  const secDel = database.db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }
  const syncMode = database.db.prepare('PRAGMA synchronous').get() as { synchronous: number }
  const autoCp = database.db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }
  expect(secDel.secure_delete).toBe(1)
  expect(syncMode.synchronous).toBe(1) // NORMAL = 1
  expect(autoCp.wal_autocheckpoint).toBe(8000)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-plan-k-step4-'))
  db = new GlassmailDB(dir)
})

afterEach(() => {
  try {
    db.close()
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('Plan K Step 4 — 1. Chunked Empty Trash with rescued-thread preservation & atomic outbox', () => {
  it('re-queries Trash each chunk, preserves mid-delete rescued threads, keeps partial Inbox mail, and commits outbox atomically', async () => {
    const imapAcc = makeAccount('imap-1', 'imap')
    const gmailAcc = makeAccount('gmail-1', 'gmail')
    db.upsertAccount(imapAcc)
    db.upsertAccount(gmailAcc)

    // Seed 75 IMAP Trash threads (ordered newest first so older threads land in later chunks)
    for (let i = 0; i < 75; i += 1) {
      db.upsertMessageAndThread(
        makeMessage({
          accountId: imapAcc.id,
          remoteId: `trash-${i}`,
          folderRole: 'trash',
          date: 1_700_000_000_000 + i * 1000
        }),
        `trash-${i}`
      )
    }

    // Seed 1 partial thread that has a newer Trash message + an older Inbox message
    db.upsertMessageAndThread(
      makeMessage({
        accountId: imapAcc.id,
        remoteId: 'partial-inbox',
        remoteThreadId: 'partial-th',
        folderRole: 'inbox',
        folderName: 'Inbox',
        date: 1_700_000_001_000
      }),
      'partial-th'
    )
    db.upsertMessageAndThread(
      makeMessage({
        accountId: imapAcc.id,
        remoteId: 'partial-trash',
        remoteThreadId: 'partial-th',
        folderRole: 'trash',
        folderName: 'Trash',
        date: 1_700_000_999_000
      }),
      'partial-th'
    )
    // Put the partial thread in Trash folder_role so Empty Trash visits it
    db.db.prepare("UPDATE threads SET folder_role = 'trash' WHERE id = ?").run(`${imapAcc.id}|partial-th`)

    // Seed 1 Gmail Trash thread (must be excluded when excludeAccountIds includes gmailAcc.id)
    db.upsertMessageAndThread(
      makeMessage({
        accountId: gmailAcc.id,
        remoteId: 'gmail-trash-1',
        folderRole: 'trash',
        date: 1_700_000_500_000
      }),
      'gmail-trash-1'
    )

    const countsBefore = db.countThreadsInFolderByAccount('trash')
    expect(countsBefore.get(imapAcc.id)).toBe(76)
    expect(countsBefore.get(gmailAcc.id)).toBe(1)

    const syncMgr = new SyncManager(db, { get: () => null, set: () => {}, delete: () => {} } as never, () => {})
    const rescuedThreadId = `${imapAcc.id}|trash-0` // oldest -> will be in a later chunk
    let rescued = false
    const accountsToDrain = new Set<string>()

    const res = await db.deleteMessagesInFolderChunked({
      role: 'trash',
      excludeAccountIds: [gmailAcc.id],
      batchSize: 15,
      onChunkSnapshotsInTx: (chunkSnapshots) => {
        for (const accId of syncMgr.enqueueMutationSnapshotsInCurrentTx(chunkSnapshots, 'delete')) {
          accountsToDrain.add(accId)
        }
      },
      onChunkCommitted: ({ chunks }) => {
        if (chunks === 1 && !rescued) {
          rescued = true
          // User rescues trash-0 back to Inbox mid-Empty-Trash!
          db.moveThreads([rescuedThreadId], 'inbox', 'Inbox')
        }
      }
    })

    expect(rescued).toBe(true)
    expect(res.chunks).toBeGreaterThanOrEqual(4)
    expect(res.deletedThreads).toBe(75) // 76 IMAP trash threads minus 1 rescued = 75
    expect(accountsToDrain.has(imapAcc.id)).toBe(true)

    // Rescued thread survived in Inbox and was NOT queued for remote delete
    const rescuedDetail = db.getThreadDetail(rescuedThreadId)
    expect(rescuedDetail?.folderRole).toBe('inbox')
    const outbox = db.listRemoteMutations({ accountIds: [imapAcc.id] })
    expect(outbox).toHaveLength(75)
    expect(outbox.some((m) => m.threadId === rescuedThreadId)).toBe(false)

    // Partial thread kept its Inbox message while losing its Trash message
    const partialDetail = db.getThreadDetail(`${imapAcc.id}|partial-th`)
    expect(partialDetail?.folderRole).toBe('inbox')
    expect(partialDetail?.messages.map((m) => m.remoteId)).toEqual(['partial-inbox'])

    // Gmail Trash was left untouched
    expect(db.countThreadsInFolderByAccount('trash').get(gmailAcc.id)).toBe(1)
    expect(db.countThreadsInFolderByAccount('trash').get(imapAcc.id) ?? 0).toBe(0)

    assertDbAndFtsHealthy(db)
  })
})

describe('Plan K Step 4 — 2. Chunked Remove Account, sender-privacy parity, SyncManager.stopAccount & crash-resume', () => {
  function seedTwoAccountsWithLearnedData(): { removeAcc: Account; keepAcc: Account } {
    const removeAcc = makeAccount('acc-remove', 'imap', 'remove@example.com')
    const keepAcc = makeAccount('acc-keep', 'imap', 'keep@example.com')
    db.upsertAccount(removeAcc)
    db.upsertAccount(keepAcc)

    // Unique sender in the VERY FIRST threads of acc-remove (so a mid-delete crash deletes it first!)
    for (let i = 0; i < 45; i += 1) {
      const fromEmail =
        i === 0
          ? 'unique-only@unique-domain.example.net'
          : i === 1
            ? 'shared@shared-domain.example.net'
            : `bulk-${i}@unique-domain.example.net`
      db.upsertMessageAndThread(
        makeMessage({
          accountId: removeAcc.id,
          remoteId: `rm-${i}`,
          folderRole: 'inbox',
          fromEmail,
          date: 1_700_000_000_000 + i * 1000
        }),
        `rm-${i}`
      )
    }

    // Seed acc-keep with shared sender + another user on shared-domain.example.net
    for (let i = 0; i < 25; i += 1) {
      const fromEmail =
        i === 18
          ? 'shared@shared-domain.example.net'
          : i === 22
            ? 'other@shared-domain.example.net'
            : `keep-${i}@other-keep.example.org`
      db.upsertMessageAndThread(
        makeMessage({
          accountId: keepAcc.id,
          remoteId: `kp-${i}`,
          folderRole: 'inbox',
          fromEmail,
          date: 1_700_000_000_000 + i * 1000
        }),
        `kp-${i}`
      )
    }

    // Learned sender profiles
    const now = Date.now()
    db.db
      .prepare(
        'INSERT INTO sender_profiles (sender_email, sender_domain, display_name, total_seen, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('unique-only@unique-domain.example.net', 'unique-domain.example.net', 'Unique', 3, now)
    db.db
      .prepare(
        'INSERT INTO sender_profiles (sender_email, sender_domain, display_name, total_seen, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('shared@shared-domain.example.net', 'shared-domain.example.net', 'Shared', 5, now)

    // Learned habit suggestions (both email-scoped and domain-scoped)
    const insHabit = db.db.prepare(`
      INSERT INTO habit_suggestions (
        id, kind, pattern_key, sender_email, sender_domain, title, reason, rule_prompt, sample_count, status, created_at
      ) VALUES (?, 'auto_archive', ?, ?, ?, 'Rule', 'Reason', 'Archive mail', 3, 'pending', ?)
    `)
    insHabit.run('hs-unique-email', 'pk-ue', 'unique-only@unique-domain.example.net', null, now)
    insHabit.run('hs-shared-email', 'pk-se', 'shared@shared-domain.example.net', null, now)
    insHabit.run('hs-unique-domain', 'pk-ud', null, 'unique-domain.example.net', now)
    insHabit.run('hs-shared-domain', 'pk-sd', null, 'shared-domain.example.net', now)

    // Voice profiles (one exclusive to acc-remove, one shared with acc-keep)
    db.db
      .prepare(
        'INSERT INTO voice_profiles (id, kind, name, account_ids_json, style_summary, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('vp-only', 'account', 'Only Remove', JSON.stringify([removeAcc.id]), 'Style A', now)
    db.db
      .prepare(
        'INSERT INTO voice_profiles (id, kind, name, account_ids_json, style_summary, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('vp-shared', 'account', 'Shared Voice', JSON.stringify([removeAcc.id, keepAcc.id]), 'Style B', now)

    // Autosave + split quote + kv_settings prefix
    db.upsertComposerAutosaveCompact({
      draftKey: 'reply:rm-0',
      accountId: removeAcc.id,
      to: ['unique-only@unique-domain.example.net'],
      cc: [],
      bcc: [],
      subject: 'Re: Hi',
      bodyHtml: '<p>Draft</p>',
      bodyText: 'Draft',
      quotedMessageJson: JSON.stringify({ bodyHtml: '<p>Quoted</p>' }),
      quotedMessageHash: 'h1'
    })
    db.setRawKv(`imap_folder_state:${removeAcc.id}:INBOX`, '{"uidValidity":1}')

    return { removeAcc, keepAcc }
  }

  it('removes account in chunks with exact sender-privacy parity and cleans up all associated records', async () => {
    const { removeAcc, keepAcc } = seedTwoAccountsWithLearnedData()

    const res = await db.deleteAccountChunked(removeAcc.id, {
      batchSize: 12,
      senderScanBatchSize: 7
    })
    expect(res.completed).toBe(true)
    expect(res.chunks).toBeGreaterThanOrEqual(3)
    expect(res.deletedThreads).toBe(45)

    // Account, its mail, autosave quotes, and kv prefixes are gone
    expect(db.getAccount(removeAcc.id)).toBeNull()
    expect(db.listPendingAccountDeletions()).toEqual([])
    expect(db.getRawKv(PENDING_ACCOUNT_DELETION_KEY)).toBeNull()
    expect(db.getRawKv(`imap_folder_state:${removeAcc.id}:INBOX`)).toBeNull()
    expect(
      db.db.prepare('SELECT COUNT(*) AS c FROM composer_autosave_quotes WHERE account_id = ?').get(removeAcc.id)
    ).toEqual({ c: 0 })

    // Sender-privacy parity: unique removed, shared kept
    const remainingProfiles = (
      db.db.prepare('SELECT sender_email FROM sender_profiles').all() as { sender_email: string }[]
    ).map((r) => r.sender_email)
    expect(remainingProfiles).toEqual(['shared@shared-domain.example.net'])

    const remainingHabits = (
      db.db.prepare('SELECT id FROM habit_suggestions ORDER BY id').all() as { id: string }[]
    ).map((r) => r.id)
    expect(remainingHabits).toEqual(['hs-shared-domain', 'hs-shared-email'])

    // Voice profiles updated/pruned accurately
    const voices = db.listVoiceProfiles()
    expect(voices.map((v) => v.id)).toEqual(['vp-shared'])
    expect(voices[0].accountIds).toEqual([keepAcc.id])

    // Kept account untouched
    expect(db.listThreads({ accountIds: [keepAcc.id], mailbox: 'inbox', limit: 100 })).toHaveLength(25)
    assertDbAndFtsHealthy(db)
  })

  it('persists pending_account_deletion before deleting mail and resumes after a simulated crash with full sender-privacy parity', async () => {
    const { removeAcc, keepAcc } = seedTwoAccountsWithLearnedData()

    // Simulate crash right after chunk 2 (already deleted rm-0 containing unique-only@unique-domain.example.net!)
    const partial = await db.deleteAccountChunked(removeAcc.id, {
      batchSize: 12,
      senderScanBatchSize: 10,
      shouldStopAfterChunk: (chunkIdx) => chunkIdx === 2
    })
    expect(partial.completed).toBe(false)
    expect(partial.deletedThreads).toBe(24)

    // Verify durable pending marker persisted in raw_kv with pre-collected senders
    const pendingBeforeRestart = db.listPendingAccountDeletions()
    expect(pendingBeforeRestart).toHaveLength(1)
    expect(pendingBeforeRestart[0].accountId).toBe(removeAcc.id)
    expect(pendingBeforeRestart[0].sendersCollected).toBe(true)
    expect(pendingBeforeRestart[0].accountSenders).toContain('unique-only@unique-domain.example.net')
    // rm-0 is already gone from messages table before restart!
    expect(db.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(`${removeAcc.id}:rm-0`)).toBeUndefined()

    // Simulate app restart: close and reopen GlassmailDB on the same folder
    db.close()
    db = new GlassmailDB(dir)

    const pendingAfterRestart = db.listPendingAccountDeletions()
    expect(pendingAfterRestart).toHaveLength(1)
    expect(pendingAfterRestart[0].accountId).toBe(removeAcc.id)

    // Resume deletion cleanly
    const resumed = await db.deleteAccountChunked(removeAcc.id, {
      batchSize: 12,
      senderScanBatchSize: 10
    })
    expect(resumed.completed).toBe(true)
    expect(db.getAccount(removeAcc.id)).toBeNull()
    expect(db.listPendingAccountDeletions()).toEqual([])

    // Even though rm-0 was deleted BEFORE the crash, its sender profile & habit suggestions are STILL removed!
    const remainingProfiles = (
      db.db.prepare('SELECT sender_email FROM sender_profiles').all() as { sender_email: string }[]
    ).map((r) => r.sender_email)
    expect(remainingProfiles).toEqual(['shared@shared-domain.example.net'])

    const remainingHabits = (
      db.db.prepare('SELECT id FROM habit_suggestions ORDER BY id').all() as { id: string }[]
    ).map((r) => r.id)
    expect(remainingHabits).toEqual(['hs-shared-domain', 'hs-shared-email'])
    expect(db.listThreads({ accountIds: [keepAcc.id], mailbox: 'inbox', limit: 100 })).toHaveLength(25)

    assertDbAndFtsHealthy(db)
  })

  it('SyncManager.stopAccount blocks new syncs for an account being deleted', async () => {
    const acc = makeAccount('acc-stop', 'imap')
    db.upsertAccount(acc)
    const syncMgr = new SyncManager(db, { get: () => null, set: () => {}, delete: () => {} } as never, () => {})

    await syncMgr.stopAccount(acc.id)
    const syncRes = await syncMgr.syncAccount(acc.id)
    expect(syncRes).toEqual({ ok: true, synced: 0 })
    syncMgr.clearAccountDeleting(acc.id)
  })
})

describe('Plan K Step 4 — 3. Chunked reconcileFolderMessages with mid-way consistency', () => {
  it('chunks large (>200) folder reconciliations, stays thread-consistent if stopped halfway, and finishes on next sync', async () => {
    const acc = makeAccount('acc-rec', 'imap')
    db.upsertAccount(acc)

    const liveIds: string[] = []
    // 140 threads x 2 stale messages = 280 stale messages; plus 60 threads with 1 live + 1 stale = 340 stale total
    for (let i = 0; i < 140; i += 1) {
      for (let m = 0; m < 2; m += 1) {
        db.upsertMessageAndThread(
          makeMessage({
            accountId: acc.id,
            remoteId: `stale-full-${i}-${m}`,
            remoteThreadId: `th-full-${i}`,
            folderRole: 'inbox',
            date: 1_700_000_000_000 + i * 1000 + m
          }),
          `th-full-${i}`
        )
      }
    }
    for (let i = 0; i < 60; i += 1) {
      const liveId = `live-${i}`
      liveIds.push(liveId)
      db.upsertMessageAndThread(
        makeMessage({
          accountId: acc.id,
          remoteId: liveId,
          remoteThreadId: `th-mixed-${i}`,
          folderRole: 'inbox',
          date: 1_700_001_000_000 + i * 1000
        }),
        `th-mixed-${i}`
      )
      db.upsertMessageAndThread(
        makeMessage({
          accountId: acc.id,
          remoteId: `stale-mixed-${i}`,
          remoteThreadId: `th-mixed-${i}`,
          folderRole: 'inbox',
          date: 1_700_001_000_000 + i * 1000 + 500
        }),
        `th-mixed-${i}`
      )
    }

    // Also add an unsynced local-draft that must never be wiped
    db.upsertMessageAndThread(
      makeMessage({
        accountId: acc.id,
        remoteId: 'local-draft-keep',
        remoteThreadId: 'th-local-draft',
        folderRole: 'inbox',
        date: 1_700_002_000_000
      }),
      'th-local-draft'
    )

    // Pass 1: stop halfway after chunk 2 (batchSize 75 -> 150 removed)
    const removedPass1 = await db.reconcileFolderMessagesChunked(acc.id, 'inbox', liveIds, undefined, {
      batchSize: 75,
      shouldStopAfterChunk: (chunkIdx) => chunkIdx === 2
    })
    expect(removedPass1).toBe(150)

    // Every surviving thread MUST have accurate message_count and at least 1 message row
    const inconsistent = db.db
      .prepare(`
        SELECT t.id, t.message_count, (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS actual
        FROM threads t
        WHERE t.account_id = ?
          AND (actual = 0 OR actual != t.message_count)
      `)
      .all(acc.id)
    expect(inconsistent).toEqual([])
    assertDbAndFtsHealthy(db)

    // Pass 2 (next sync): reconciles the remaining 190 stale messages cleanly
    const removedPass2 = await db.reconcileFolderMessagesChunked(acc.id, 'inbox', liveIds, undefined, {
      batchSize: 75
    })
    expect(removedPass2).toBe(190)

    // Only the 60 live messages + 1 local-draft remain
    const remainingCount = db.db
      .prepare('SELECT COUNT(*) AS c FROM messages WHERE account_id = ?')
      .get(acc.id) as { c: number }
    expect(remainingCount.c).toBe(61)
    expect(db.db.prepare('SELECT 1 FROM messages WHERE remote_id = ?').get('local-draft-keep')).toBeTruthy()
    assertDbAndFtsHealthy(db)
  })
})

describe('Plan K Step 4 — 4. Worker-thread WAL PASSIVE checkpoint & secure_delete zero-fill invariants', () => {
  it('triggers off-main-thread WAL PASSIVE checkpoints, zero-fills deleted mail bytes, and passes quick_check + FTS5 integrity', async () => {
    const acc = makeAccount('acc-wal', 'imap')
    db.upsertAccount(acc)

    const sentinel = 'SUPERSECRET_ZEROFILL_SENTINEL_99887766'
    const bigBody = `${sentinel} `.repeat(300) // ~11.7 KB per message -> > 450 KB across 40 messages

    for (let i = 0; i < 40; i += 1) {
      db.upsertMessageAndThread(
        makeMessage({
          accountId: acc.id,
          remoteId: `sec-${i}`,
          folderRole: 'trash',
          bodyText: `${bigBody} #${i}`,
          date: 1_700_000_000_000 + i * 1000
        }),
        `sec-${i}`
      )
    }

    // Use a 32 KB WAL threshold so the real worker_threads WAL PASSIVE checkpoint runs during deletion
    const res = await db.deleteMessagesInFolderChunked({
      role: 'trash',
      batchSize: 10,
      walCheckpointThresholdBytes: 32 * 1024
    })
    expect(res.deletedThreads).toBe(40)
    expect(res.walCheckpoints).toBeGreaterThanOrEqual(1)

    // Direct worker checkpoint helper also succeeds cleanly
    const cp = await runWalCheckpointInWorker(db.dbPath)
    expect(cp.ok).toBe(true)
    expect(cp.busy).toBe(0)

    // Merge FTS5 delete tombstones and truncate WAL so all freed pages are flushed to the main DB file
    while (db.tidySearchIndex()) {
      // merge remaining FTS5 segments
    }
    db.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    assertDbAndFtsHealthy(db)

    // Verify deleted mail bytes are completely zeroed / absent from the main SQLite file on disk
    const rawBytes = readFileSync(db.dbPath)
    expect(rawBytes.includes(Buffer.from(sentinel, 'utf8'))).toBe(false)
  })
})
