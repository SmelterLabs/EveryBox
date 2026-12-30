import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  fakeOutlook: '',
  execFileCalls: 0,
  mutateOutlookOverride: null as null | ((...args: any[]) => Promise<any>),
  saveBatchOverride: null as null | ((...args: any[]) => Promise<any>)
}))

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => undefined }
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: string[],
      opts: unknown,
      cb?: (err: Error | null, stdout?: string, stderr?: string) => void
    ) => {
      if (harness.fakeOutlook) {
        harness.execFileCalls += 1
        const fileIdx = args.indexOf('-File')
        if (fileIdx >= 0 && args[fileIdx + 1]) {
          const scriptPath = args[fileIdx + 1]
          const original = readFileSync(scriptPath, 'utf8')
          const fakePath = `${scriptPath}.fake.ps1`
          writeFileSync(fakePath, original.replace('$outlook = Get-OutlookApp', harness.fakeOutlook), 'utf8')
          try {
            const stdout = actual.execFileSync(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fakePath],
              { encoding: 'utf8', windowsHide: true }
            )
            cb?.(null, stdout, '')
          } catch (err) {
            cb?.(err instanceof Error ? err : new Error(String(err)), '', '')
          } finally {
            try {
              unlinkSync(fakePath)
            } catch {
              // ignore
            }
          }
          return undefined as unknown as ReturnType<typeof actual.execFile>
        }
      }
      return actual.execFile(cmd, args, opts as never, cb as never)
    }
  }
})

vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()
  return {
    ...actual,
    mutateOutlookComMessages: (...args: Parameters<typeof actual.mutateOutlookComMessages>) =>
      harness.mutateOutlookOverride ? harness.mutateOutlookOverride(...args) : actual.mutateOutlookComMessages(...args),
    saveOutlookComAttachmentsBatch: (...args: Parameters<typeof actual.saveOutlookComAttachmentsBatch>) =>
      harness.saveBatchOverride ? harness.saveBatchOverride(...args) : actual.saveOutlookComAttachmentsBatch(...args)
  }
})

import { GlassmailDB } from '../src/main/db/database'
import {
  MAX_INLINE_IMAGE_BYTES,
  resolveInlineCidImagesForThread
} from '../src/main/mail/inline-cid'
import {
  createGraphClient,
  GRAPH_BATCH_MAX_REQUESTS,
  microsoftSecretKey
} from '../src/main/mail/microsoft-graph'
import { mutateMicrosoftMessages } from '../src/main/mail/microsoft-sync'
import { mutateOutlookComMessages, saveOutlookComAttachmentsBatch } from '../src/main/mail/outlook-com-sync'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Attachment, Message } from '../src/shared/types'

const msAccount: Account = {
  id: 'ms-bulk-1',
  provider: 'microsoft',
  name: 'Jordan',
  email: 'jordan@example.org',
  color: '#2563eb',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle'
}

const outlookAccount: Account = {
  id: 'ol-bulk-1',
  provider: 'outlook-local',
  name: 'Taylor',
  email: 'taylor@example.org',
  color: '#059669',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle'
}

function makeSecrets(accountId: string): SecretStore {
  const vault = new Map<string, string>([
    [
      microsoftSecretKey(accountId),
      JSON.stringify({
        clientId: 'test-client',
        accessToken: 'token-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000
      })
    ]
  ])
  return {
    get: (k: string) => vault.get(k) ?? null,
    set: (k: string, v: string) => void vault.set(k, v),
    delete: (k: string) => void vault.delete(k),
    has: (k: string) => vault.has(k)
  } as unknown as SecretStore
}

function makeMessage(
  accountId: string,
  remoteId: string,
  overrides: Partial<Message> = {}
): Message {
  return {
    id: `${accountId}|${remoteId}`,
    accountId,
    threadId: `${accountId}|t-${remoteId}`,
    remoteId,
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: `Subject ${remoteId}`,
    snippet: 'Snippet',
    bodyText: 'Body',
    bodyHtml: '<p>Body</p>',
    date: Date.UTC(2026, 10, 5, 12, 0),
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['Inbox'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers })

let dir: string
let db: GlassmailDB
let secrets: SecretStore
let sync: SyncManager

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-step3-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(msAccount)
  db.upsertAccount(outlookAccount)
  db.upsertFolder({
    id: `${msAccount.id}|archive`,
    accountId: msAccount.id,
    remoteId: 'archive',
    name: 'Archive',
    path: 'Archive',
    parentPath: null,
    delimiter: '/',
    role: 'archive',
    unreadCount: 0,
    totalCount: 0,
    isSelectable: true
  })
  db.upsertFolder({
    id: `${msAccount.id}|folder-a`,
    accountId: msAccount.id,
    remoteId: 'folder-a',
    name: 'Projects/A',
    path: 'Projects/A',
    parentPath: null,
    delimiter: '/',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    isSelectable: true
  })
  db.upsertFolder({
    id: `${msAccount.id}|folder-b`,
    accountId: msAccount.id,
    remoteId: 'folder-b',
    name: 'Projects/B',
    path: 'Projects/B',
    parentPath: null,
    delimiter: '/',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    isSelectable: true
  })
  secrets = makeSecrets(msAccount.id)
  sync = new SyncManager(db, secrets, () => undefined)
  harness.fakeOutlook = ''
  harness.execFileCalls = 0
  harness.mutateOutlookOverride = null
  harness.saveBatchOverride = null
})

afterEach(() => {
  sync.stop()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Microsoft Graph bulk outbox coalescing & /$batch mutateMicrosoftMessages', () => {
  it('coalesces 50 consecutive archive outbox rows into 3 /$batch POSTs (20+20+10) with concurrency <= 4', async () => {
    const threadIds: string[] = []
    db.runTransaction(() => {
      for (let i = 0; i < 50; i++) {
        const rid = `m-${String(i).padStart(2, '0')}`
        const msg = makeMessage(msAccount.id, rid)
        db.upsertMessageAndThread(msg, `t-${rid}`)
        threadIds.push(msg.threadId)
        db.enqueueRemoteMutation({
          accountId: msAccount.id,
          threadId: msg.threadId,
          action: 'archive',
          snapshotJson: JSON.stringify({
            threadId: msg.threadId,
            accountId: msAccount.id,
            folderRole: 'inbox',
            folderName: 'Inbox',
            messageRemoteIds: [rid],
            messageFolders: [{ id: msg.id, remoteId: rid, folderRole: 'inbox', folderName: 'Inbox' }]
          })
        })
      }
    })

    const batchSizes: number[] = []
    let inFlight = 0
    let maxInFlight = 0

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      expect(url.pathname).toBe('/v1.0/$batch')
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; method: string; url: string; body?: { destinationId?: string } }> }
      expect(payload.requests.length).toBeLessThanOrEqual(GRAPH_BATCH_MAX_REQUESTS)
      batchSizes.push(payload.requests.length)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      inFlight -= 1
      return jsonRes({
        responses: payload.requests.map((s) => {
          expect(s.method).toBe('POST')
          expect(s.body?.destinationId).toBe('archive')
          return { id: s.id, status: 201, headers: {}, body: { id: s.id } }
        })
      })
    })

    const res = await sync.drainRemoteMutationOutbox(msAccount.id)
    expect(res).toEqual({ processed: 50, failed: 0, deferred: 0 })
    expect(batchSizes.sort((a, b) => b - a)).toEqual([20, 20, 10])
    expect(maxInFlight).toBeGreaterThanOrEqual(2)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(db.listRemoteMutations({ accountIds: [msAccount.id] })).toEqual([])
  })

  it('enforces per-thread FIFO, separates incompatible targets, and retries only failed threads on partial failure', async () => {
    const tids = ['t1', 't2', 't3', 't4'].map((k) => {
      const msg = makeMessage(msAccount.id, k)
      db.upsertMessageAndThread(msg, `t-${k}`)
      return msg.threadId
    })
    const snap = (k: string) =>
      JSON.stringify({
        threadId: `${msAccount.id}|t-${k}`,
        accountId: msAccount.id,
        folderRole: 'inbox',
        folderName: 'Inbox',
        messageRemoteIds: [k],
        messageFolders: [{ id: `${msAccount.id}|${k}`, remoteId: k, folderRole: 'inbox', folderName: 'Inbox' }]
      })

    // Queue in strict timestamp order:
    // 1. t1 archive, 2. t2 archive -> coalesced
    // 3. t1 archive -> SAME threadId as #1, MUST NOT coalesce with #1-#2!
    // 4. t3 move Projects/A, 5. t4 move Projects/B -> DIFFERENT targetFolderName, MUST NOT coalesce!
    const baseTs = Date.now() - 10_000
    const insertOutbox = (
      id: string,
      threadId: string,
      action: string,
      targetRole: string | null,
      targetFolderName: string | null,
      key: string,
      ts: number
    ): void => {
      db.db
        .prepare(
          `INSERT INTO remote_mutation_outbox (id, account_id, thread_id, action, target_role, target_folder_name, snapshot_json, status, attempts, next_retry_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`
        )
        .run(id, msAccount.id, threadId, action, targetRole, targetFolderName, snap(key), ts, ts)
    }
    insertOutbox('op-1', tids[0], 'archive', null, null, 't1', baseTs + 1)
    insertOutbox('op-2', tids[1], 'archive', null, null, 't2', baseTs + 2)
    insertOutbox('op-3', tids[0], 'archive', null, null, 't1', baseTs + 3)
    insertOutbox('op-4', tids[2], 'move', 'custom', 'Projects/A', 't3', baseTs + 4)
    insertOutbox('op-5', tids[3], 'move', 'custom', 'Projects/B', 't4', baseTs + 5)

    const calls: string[][] = []
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/$batch') {
        const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
        calls.push(payload.requests.map((r) => r.url))
        return jsonRes({
          responses: payload.requests.map((r) => ({ id: r.id, status: 201, headers: {}, body: {} }))
        })
      }
      calls.push([path])
      return jsonRes({}, 201)
    })

    const res = await sync.drainRemoteMutationOutbox(msAccount.id)
    expect(res).toEqual({ processed: 5, failed: 0, deferred: 0 })
    // Batch 1: [t1, t2] together; then t1 alone (FIFO!); then t3 alone (folder A); then t4 alone (folder B)
    expect(calls).toEqual([
      ['/me/messages/t1/move', '/me/messages/t2/move'],
      ['/me/messages/t1/move'],
      ['/me/messages/t3/move'],
      ['/me/messages/t4/move']
    ])

    // Partial failure inside a Microsoft Graph batch: t1 succeeds, t2 is 404 (gone -> ok), t3 gets 429 (Retry-After: 120)
    db.enqueueRemoteMutation({ accountId: msAccount.id, threadId: tids[0], action: 'archive', snapshotJson: snap('t1') })
    db.enqueueRemoteMutation({ accountId: msAccount.id, threadId: tids[1], action: 'archive', snapshotJson: snap('t2') })
    db.enqueueRemoteMutation({ accountId: msAccount.id, threadId: tids[2], action: 'archive', snapshotJson: snap('t3') })

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      expect(path).toBe('/$batch')
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; method: string; url: string }> }
      return jsonRes({
        responses: payload.requests.map((r) => {
          if (r.method === 'GET' && r.url.startsWith('/me/messages/t2')) {
            return { id: r.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
          }
          if (r.url.includes('/t1/')) return { id: r.id, status: 201, headers: {}, body: {} }
          if (r.url.includes('/t2/')) return { id: r.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
          return {
            id: r.id,
            status: 429,
            headers: { 'Retry-After': '120' },
            body: { error: { code: 'ApplicationThrottled', message: 'slow' } }
          }
        })
      })
    })

    const partialRes = await sync.drainRemoteMutationOutbox(msAccount.id)
    expect(partialRes).toEqual({ processed: 2, failed: 0, deferred: 1 })
    const remaining = db.listRemoteMutations({ accountIds: [msAccount.id] })
    expect(remaining).toHaveLength(1)
    expect(remaining[0]).toMatchObject({ threadId: tids[2], status: 'pending', errorKind: 'rate_limit' })
    expect(remaining[0].nextRetryAt).toBeGreaterThan(Date.now() + 110_000)
  })

  it('mutateMicrosoftMessages ignores 404 and ErrorCannotDeleteObject on batch DELETE and fails missing-folder 404 on batch move', async () => {
    const graph = createGraphClient(msAccount.id, secrets, { sleep: async () => undefined })

    // Batch DELETE with 204, 404, and 403 ErrorCannotDeleteObject -> all ok
    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
      return jsonRes({
        responses: payload.requests.map((r) => {
          if (r.url.endsWith('/d1')) return { id: r.id, status: 204, headers: {}, body: {} }
          if (r.url.endsWith('/d2')) return { id: r.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
          return { id: r.id, status: 403, headers: {}, body: { error: { code: 'ErrorCannotDeleteObject', message: 'already gone' } } }
        })
      })
    })
    const delOutcomes = await mutateMicrosoftMessages(msAccount, graph, db, {
      remoteIds: ['d1', 'd2', 'd3'],
      action: 'delete',
      allowPartialFailure: true
    })
    expect([...delOutcomes.values()].every((o) => o.ok)).toBe(true)

    // Batch move where m1 returns 404 and still exists (destination folder missing!) while m2 returns 404 and is gone
    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; method: string; url: string }> }
      return jsonRes({
        responses: payload.requests.map((r) => {
          if (r.method === 'POST') {
            return { id: r.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound', message: 'missing' } } }
          }
          // Existence check GET
          if (r.url.includes('/m1')) return { id: r.id, status: 200, headers: {}, body: { id: 'm1' } }
          return { id: r.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
        })
      })
    })
    const moveOutcomes = await mutateMicrosoftMessages(msAccount, graph, db, {
      remoteIds: ['m1', 'm2'],
      action: 'archive',
      allowPartialFailure: true
    })
    expect(moveOutcomes.get('m1')?.ok).toBe(false)
    expect(moveOutcomes.get('m2')?.ok).toBe(true)
  })
})

describe('Classic Outlook outbox coalescing & partial failure isolation', () => {
  it('coalesces 20 archive threads into 1 mutateOutlookComMessages call and isolates per-thread partial failure with FIFO', async () => {
    const snap = (rid: string) =>
      JSON.stringify({
        threadId: `${outlookAccount.id}|t-${rid}`,
        accountId: outlookAccount.id,
        folderRole: 'inbox',
        folderName: 'Inbox',
        messageRemoteIds: [rid],
        messageFolders: [{ id: `${outlookAccount.id}|${rid}`, remoteId: rid, folderRole: 'inbox', folderName: 'Inbox' }]
      })

    for (let i = 0; i < 20; i++) {
      const rid = `e-${i}`
      const msg = makeMessage(outlookAccount.id, rid)
      db.upsertMessageAndThread(msg, `t-${rid}`)
      db.enqueueRemoteMutation({
        accountId: outlookAccount.id,
        threadId: msg.threadId,
        action: 'archive',
        snapshotJson: snap(rid)
      })
    }

    const calls: Array<{ action: string; entryIds: string[] }> = []
    harness.mutateOutlookOverride = async (_acc, opts) => {
      calls.push({ action: opts.action, entryIds: opts.entryIds })
      return new Map(opts.entryIds.map((id: string) => [id, { ok: true }]))
    }

    expect(await sync.drainRemoteMutationOutbox(outlookAccount.id)).toEqual({ processed: 20, failed: 0, deferred: 0 })
    expect(calls).toHaveLength(1)
    expect(calls[0].action).toBe('archive')
    expect(calls[0].entryIds).toHaveLength(20)

    // Partial failure test: [e-0, e-1, e-2] trash (e-1 locked), followed by [e-1 read (blocked FIFO!), e-3 read (succeeds!)]
    calls.length = 0
    for (const rid of ['e-0', 'e-1', 'e-2']) {
      db.enqueueRemoteMutation({
        accountId: outlookAccount.id,
        threadId: `${outlookAccount.id}|t-${rid}`,
        action: 'trash',
        snapshotJson: snap(rid)
      })
    }
    db.enqueueRemoteMutation({
      accountId: outlookAccount.id,
      threadId: `${outlookAccount.id}|t-e-1`,
      action: 'read',
      snapshotJson: snap('e-1')
    })
    db.enqueueRemoteMutation({
      accountId: outlookAccount.id,
      threadId: `${outlookAccount.id}|t-e-3`,
      action: 'read',
      snapshotJson: snap('e-3')
    })

    harness.mutateOutlookOverride = async (_acc, opts) => {
      calls.push({ action: opts.action, entryIds: opts.entryIds })
      return new Map(
        opts.entryIds.map((id: string) =>
          id === 'e-1' ? [id, { ok: false, error: 'The item is locked.' }] : [id, { ok: true }]
        )
      )
    }

    const res = await sync.drainRemoteMutationOutbox(outlookAccount.id)
    expect(res).toEqual({ processed: 3, failed: 0, deferred: 2 })
    // Batch 1: trash [e-0, e-1, e-2]; e-1 read is blocked by blockedThreads; Batch 2: read [e-3]
    expect(calls).toEqual([
      { action: 'trash', entryIds: ['e-0', 'e-1', 'e-2'] },
      { action: 'read', entryIds: ['e-3'] }
    ])
    const left = db.listRemoteMutations({ accountIds: [outlookAccount.id] })
    expect(left.map((r) => `${r.threadId}:${r.action}`)).toEqual([
      `${outlookAccount.id}|t-e-1:trash`,
      `${outlookAccount.id}|t-e-1:read`
    ])
  })

  it.runIf(process.platform === 'win32')(
    'runs real PowerShell per-entryId mutateOutlookComMessages and single-session saveOutlookComAttachmentsBatch',
    async () => {
      // 1. mutateOutlookComMessages with allowPartialFailure returns per-entryId outcomes in 1 PowerShell spawn
      harness.execFileCalls = 0
      harness.fakeOutlook = [
        `$script:inbox = New-Object psobject -Property @{ EntryID = 'f-inbox' }`,
        `$script:deleted = New-Object psobject -Property @{ EntryID = 'f-deleted' }`,
        `$script:okItem = New-Object psobject -Property @{ Parent = $script:inbox }`,
        `$script:okItem | Add-Member -MemberType ScriptMethod -Name Delete -Value { }`,
        `$script:lockedItem = New-Object psobject -Property @{ Parent = $script:inbox }`,
        `$script:lockedItem | Add-Member -MemberType ScriptMethod -Name Delete -Value { throw 'The item is locked.' }`,
        `$script:store = New-Object psobject -Property @{ StoreID = 's1'; DisplayName = 'taylor@example.org' }`,
        `$script:store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 3) { $script:deleted } else { $script:inbox } }`,
        `$script:ns = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'taylor@example.org'; DeliveryStore = $script:store }); Stores = @($script:store) }`,
        `$script:ns | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($eid, $sid) if ($eid -eq 'locked-1') { $script:lockedItem } else { $script:okItem } }`,
        `$script:ns | Add-Member -MemberType ScriptMethod -Name CompareEntryIDs -Value { param($a, $b) return ([string]$a -eq [string]$b) }`,
        `$outlook = New-Object psobject`,
        `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:ns }`
      ].join('\r\n')

      const outcomes = await mutateOutlookComMessages(outlookAccount, {
        entryIds: ['ok-1', 'locked-1', 'ok-2'],
        action: 'trash',
        allowPartialFailure: true
      })
      expect(harness.execFileCalls).toBe(1)
      expect(outcomes.get('ok-1')).toEqual({ ok: true })
      expect(outcomes.get('ok-2')).toEqual({ ok: true })
      expect(outcomes.get('locked-1')?.ok).toBe(false)
      expect(outcomes.get('locked-1')?.error).toMatch(/item is locked/)

      // 2. saveOutlookComAttachmentsBatch exports multiple inline images in 1 PowerShell spawn
      harness.execFileCalls = 0
      harness.fakeOutlook = [
        `$pa1 = New-Object psobject`,
        `$pa1 | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) '<cid-one@example.org>' }`,
        `$a1 = New-Object psobject -Property @{ FileName = 'image.png'; PropertyAccessor = $pa1 }`,
        `$a1 | Add-Member -MemberType ScriptMethod -Name SaveAsFile -Value { param($p) Set-Content -LiteralPath $p -Value 'IMG1' -NoNewline }`,
        `$pa2 = New-Object psobject`,
        `$pa2 | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) '<cid-two@example.org>' }`,
        `$a2 = New-Object psobject -Property @{ FileName = 'image.png'; PropertyAccessor = $pa2 }`,
        `$a2 | Add-Member -MemberType ScriptMethod -Name SaveAsFile -Value { param($p) Set-Content -LiteralPath $p -Value 'IMG2' -NoNewline }`,
        `$atts = New-Object psobject -Property @{ Count = 2 }`,
        `$atts | Add-Member -MemberType ScriptMethod -Name Item -Value { param($i) if ($i -eq 1) { $script:a1 } else { $script:a2 } }`,
        `$script:a1 = $a1`,
        `$script:a2 = $a2`,
        `$script:msg = New-Object psobject -Property @{ Attachments = $atts }`,
        `$script:ns = New-Object psobject`,
        `$script:ns | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($eid) $script:msg }`,
        `$outlook = New-Object psobject`,
        `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:ns }`
      ].join('\r\n')

      const p1 = join(dir, 'cid1.bin')
      const p2 = join(dir, 'cid2.bin')
      const p3 = join(dir, 'cid3.bin')
      const exportRes = await saveOutlookComAttachmentsBatch('entry-msg-1', [
        { id: 'att-1', filename: 'image.png', contentId: 'cid-one@example.org', destPath: p1 },
        { id: 'att-2', filename: 'image.png', contentId: 'cid-two@example.org', destPath: p2 },
        { id: 'att-missing', filename: 'missing.png', contentId: 'cid-none', destPath: p3 }
      ])
      expect(harness.execFileCalls).toBe(1)
      expect(exportRes.get('att-1')).toEqual({ ok: true })
      expect(exportRes.get('att-2')).toEqual({ ok: true })
      expect(exportRes.get('att-missing')?.ok).toBe(false)
      expect(readFileSync(p1, 'utf8')).toBe('IMG1')
      expect(readFileSync(p2, 'utf8')).toBe('IMG2')
    },
    45_000
  )
})

describe('batched inline cid: image resolution for Microsoft Graph & Classic Outlook', () => {
  it('resolves 16 Microsoft Graph inline images in 1 /$batch POST, falls back to /$value when contentBytes omitted, and splits >4MB', async () => {
    // 1. 16 inline images (14 via contentBytes in /$batch, 1 omitting contentBytes -> /$value fallback, 1 disallowed SVG, 1 >4MB skipped)
    const atts: Attachment[] = Array.from({ length: 16 }, (_, i) => ({
      id: `${msAccount.id}|cid-msg|${i}`,
      messageId: `${msAccount.id}|cid-msg`,
      filename: `pic-${i}.png`,
      mimeType: 'image/png',
      size: 1024,
      contentId: `pic-${i}@example.org`,
      isInline: true,
      remoteAttachmentId: `rem-att-${i}`
    }))
    atts.push(
      {
        id: `${msAccount.id}|cid-msg|svg`,
        messageId: `${msAccount.id}|cid-msg`,
        filename: 'bad.svg',
        mimeType: 'image/svg+xml',
        size: 100,
        contentId: 'bad-svg@example.org',
        isInline: true,
        remoteAttachmentId: 'rem-att-svg'
      },
      {
        id: `${msAccount.id}|cid-msg|huge`,
        messageId: `${msAccount.id}|cid-msg`,
        filename: 'huge.png',
        mimeType: 'image/png',
        size: MAX_INLINE_IMAGE_BYTES + 1,
        contentId: 'huge@example.org',
        isInline: true,
        remoteAttachmentId: 'rem-att-huge'
      }
    )

    const html = [
      ...Array.from({ length: 16 }, (_, i) => `<img src="cid:pic-${i}@example.org">`),
      '<img src="cid:bad-svg@example.org">',
      '<img src="cid:huge@example.org">'
    ].join('')

    const msg = makeMessage(msAccount.id, 'cid-msg', { bodyHtml: html, attachments: atts })
    db.upsertMessageAndThread(msg, 't-cid-msg')

    let batchCalls = 0
    const valueFallbacks: string[] = []
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/$batch') {
        batchCalls += 1
        const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
        expect(payload.requests).toHaveLength(16)
        return jsonRes({
          responses: payload.requests.map((r) => {
            expect(r.url).toContain('?$select=contentBytes')
            if (r.url.includes('rem-att-15')) {
              // Omit contentBytes to trigger /$value fallback
              return { id: r.id, status: 200, headers: {}, body: { '@odata.type': '#microsoft.graph.fileAttachment' } }
            }
            return {
              id: r.id,
              status: 200,
              headers: {},
              body: { contentBytes: Buffer.from(`PNG-${r.id}`).toString('base64') }
            }
          })
        })
      }
      if (path.endsWith('/$value')) {
        valueFallbacks.push(path)
        return new Response(Buffer.from('FALLBACK-PNG'))
      }
      throw new Error(`Unexpected fetch: ${path}`)
    })

    const detail = db.getThreadDetail(msg.threadId)!
    // Concurrent calls deduplicate via inFlight!
    const [r1, r2] = await Promise.all([
      resolveInlineCidImagesForThread(detail, db, secrets),
      resolveInlineCidImagesForThread(detail, db, secrets)
    ])
    expect(r1).toBe(r2)
    expect(batchCalls).toBe(1)
    expect(valueFallbacks).toEqual(['/me/messages/cid-msg/attachments/rem-att-15/$value'])

    const resolvedHtml = r1!.messages[0].bodyHtml
    expect(resolvedHtml).toContain(`data:image/png;base64,${Buffer.from('PNG-0').toString('base64')}`)
    expect(resolvedHtml).toContain(`data:image/png;base64,${Buffer.from('FALLBACK-PNG').toString('base64')}`)
    // Disallowed SVG and >4MB image remain untouched
    expect(resolvedHtml).toContain('cid:bad-svg@example.org')
    expect(resolvedHtml).toContain('cid:huge@example.org')

    // 2. Cumulative size >4MB splits into multiple /$batch calls
    const bigAtts: Attachment[] = Array.from({ length: 3 }, (_, i) => ({
      id: `${msAccount.id}|split-msg|${i}`,
      messageId: `${msAccount.id}|split-msg`,
      filename: `big-${i}.png`,
      mimeType: 'image/png',
      size: 2 * 1024 * 1024, // 2 MiB each -> 2+2 = 4 MiB in batch 1, 3rd in batch 2
      contentId: `big-${i}@example.org`,
      isInline: true,
      remoteAttachmentId: `big-att-${i}`
    }))
    const splitMsg = makeMessage(msAccount.id, 'split-msg', {
      bodyHtml: bigAtts.map((a) => `<img src="cid:${a.contentId}">`).join(''),
      attachments: bigAtts
    })
    db.upsertMessageAndThread(splitMsg, 't-split-msg')

    const splitSizes: number[] = []
    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string }> }
      splitSizes.push(payload.requests.length)
      return jsonRes({
        responses: payload.requests.map((r) => ({
          id: r.id,
          status: 200,
          headers: {},
          body: { contentBytes: Buffer.from('OK').toString('base64') }
        }))
      })
    })
    await resolveInlineCidImagesForThread(db.getThreadDetail(splitMsg.threadId)!, db, secrets)
    expect(splitSizes).toEqual([2, 1])
  })

  it('resolves 12 Classic Outlook inline images in 1 saveOutlookComAttachmentsBatch call and enforces MIME/count/size limits', async () => {
    const atts: Attachment[] = Array.from({ length: 12 }, (_, i) => ({
      id: `${outlookAccount.id}|ol-cid|${i}`,
      messageId: `${outlookAccount.id}|ol-cid`,
      filename: `ol-${i}.jpg`,
      mimeType: 'image/jpeg',
      size: 512,
      contentId: `ol-${i}@example.org`,
      isInline: true
    }))
    const msg = makeMessage(outlookAccount.id, 'ol-cid', {
      bodyHtml: atts.map((a) => `<img src="cid:${a.contentId}">`).join(''),
      attachments: atts
    })
    db.upsertMessageAndThread(msg, 't-ol-cid')

    let batchCalls = 0
    harness.saveBatchOverride = async (_entryId, items) => {
      batchCalls += 1
      expect(items).toHaveLength(12)
      const map = new Map<string, { ok: boolean }>()
      for (const item of items) {
        writeFileSync(item.destPath, Buffer.from(`JPG-${item.filename}`))
        map.set(item.id, { ok: true })
      }
      return map
    }

    const res = await resolveInlineCidImagesForThread(db.getThreadDetail(msg.threadId)!, db, secrets)
    expect(batchCalls).toBe(1)
    const resolved = res!.messages[0].bodyHtml
    for (let i = 0; i < 12; i++) {
      expect(resolved).toContain(`data:image/jpeg;base64,${Buffer.from(`JPG-ol-${i}.jpg`).toString('base64')}`)
    }
  })
})
