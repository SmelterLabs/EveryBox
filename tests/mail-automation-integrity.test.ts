import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Attachment, AutopilotRule, Message } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {},
  BrowserWindow: class {},
  Notification: class {
    static isSupported(): boolean {
      return false
    }
  }
}))

// A stand-in IMAP server: records connections, what was fetched and which parts were downloaded.
const imap = vi.hoisted(() => ({
  connections: 0,
  fetchQueries: [] as Record<string, unknown>[],
  downloads: [] as string[],
  structure: null as unknown,
  parts: new Map<string, Buffer>()
}))
vi.mock('imapflow', () => ({
  ImapFlow: class {
    constructor() {
      imap.connections++
    }
    on(): void {}
    async connect(): Promise<void> {}
    async list(): Promise<{ path: string; name: string }[]> {
      return [{ path: 'INBOX', name: 'INBOX' }]
    }
    async getMailboxLock(): Promise<{ release(): void }> {
      return { release() {} }
    }
    async fetchOne(_uid: string, query: Record<string, unknown>): Promise<unknown> {
      imap.fetchQueries.push(query)
      return { uid: 7, bodyStructure: imap.structure }
    }
    async download(_uid: string, part: string): Promise<unknown> {
      imap.downloads.push(part)
      return { meta: {}, content: Readable.from([imap.parts.get(part) || Buffer.alloc(0)]) }
    }
    async logout(): Promise<void> {}
  }
}))

// Classic Outlook scripts run in real Windows PowerShell with Outlook replaced by a stand-in. The draft-delete script
// gets a fake store whose Drafts folder id is 'drafts-folder'; the fake item's Delete() writes a marker file. Other
// scripts (the send) only answer ok. A script is never run unless the stand-in was put in place.
const ps = vi.hoisted(() => ({ scripts: [] as string[] }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const fake = [
    "$script:fakeItem = New-Object psobject -Property @{ Parent = (New-Object psobject -Property @{ EntryID = $env:FAKE_PARENT_ID }) }",
    "$script:fakeItem | Add-Member -MemberType ScriptMethod -Name Delete -Value { Set-Content -Path $env:FAKE_DELETE_LOG -Value 'deleted' }",
    '$script:fakeNs = New-Object psobject',
    '$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($e, $s) $script:fakeItem }',
    '$script:fakeNs | Add-Member -MemberType ScriptMethod -Name CompareEntryIDs -Value { param($a, $b) $a -eq $b }',
    "$script:fakeStore = New-Object psobject -Property @{ StoreID = 'store-1' }",
    "$script:fakeStore | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($n) if ($n -eq 16) { New-Object psobject -Property @{ EntryID = 'drafts-folder' } } else { New-Object psobject -Property @{ EntryID = \"folder-$n\" } } }",
    '$outlook = New-Object psobject',
    '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
  ].join('\r\n')
  return {
    ...actual,
    execFile: (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: { stdout: string }) => void) => {
      const scriptPath = args[args.length - 1]
      const script = readFileSync(scriptPath, 'utf8')
      ps.scripts.push(script)
      const getApp = '$outlook = Get-OutlookApp'
      const getStore = '$store = Find-TargetStore $ns $targetEmail $targetStore'
      if (!script.includes('$entryIds = ConvertFrom-Json')) return cb(null, { stdout: '{"ok":true}' })
      if (script.split(getApp).length !== 2 || script.split(getStore).length !== 2) throw new Error('stand-in not applied')
      const fakePath = `${scriptPath}.fake.ps1`
      writeFileSync(fakePath, script.replace(getApp, fake).replace(getStore, '$store = $script:fakeStore'), 'utf8')
      const stdout = actual.execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fakePath],
        { encoding: 'utf8', windowsHide: true }
      )
      unlinkSync(fakePath)
      cb(null, { stdout })
    }
  }
})

const { GlassmailDB } = await import('../src/main/db/database')
const { acceptHabitSuggestion, recordUserHabitAction } = await import('../src/main/ai/habits')
const { runAutopilotPass } = await import('../src/main/ai/autopilot')
const { resolveInlineCidImagesForThread } = await import('../src/main/mail/inline-cid')
const { mutateOutlookComMessages } = await import('../src/main/mail/outlook-com-sync')
const { SyncManager } = await import('../src/main/mail/sync-manager')
type SecretStore = import('../src/main/security/secrets').SecretStore

let dir: string
let db: InstanceType<typeof GlassmailDB>
const secrets = { get: (key: string) => (key.startsWith('imap_pass:') ? ['pass', 'word'].join('') : undefined) } as unknown as SecretStore
const HOUR = 3600_000

const addAccount = (id: string, provider: Account['provider']): Account => {
  const account = {
    id,
    provider,
    name: id,
    email: `${id}@example.com`,
    color: '#888888',
    signatureHtml: '',
    isEnabled: true,
    imapHost: 'imap.example.invalid',
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account
  db.upsertAccount(account)
  return account
}

let seq = 0
const addMessage = (m: Partial<Message> & { accountId: string; threadId: string }): Message => {
  seq++
  const msg: Message = {
    id: `${m.threadId}-m${seq}`,
    remoteId: String(1000 + seq),
    from: { name: 'Someone', email: 'someone@example.com' },
    to: [{ name: 'Me', email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Hello',
    snippet: 'hello',
    bodyText: 'hello',
    bodyHtml: '',
    date: Date.now() - 5 * HOUR,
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
  }
  db.upsertMessageAndThread(msg, m.threadId)
  return msg
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-automation-'))
  db = new GlassmailDB(dir)
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('learned sender rules', () => {
  it('ignores sender addresses that are not a full mailbox address', () => {
    for (let i = 0; i < 4; i++) {
      const res = recordUserHabitAction(db, { senderEmail: '@example.com', displayName: 'Weekly Deals', action: 'trash' })
      expect(res.newSuggestion).toBeNull()
    }
    expect(db.listRecentHabitEventsForSender('@example.com', 20)).toEqual([])
    expect(db.getSenderProfile('@example.com')).toBeFalsy()
  })

  it('names the address in the suggestion and turns it into a rule for exactly that address', async () => {
    let suggestion = null
    for (let i = 0; i < 3; i++) {
      suggestion =
        recordUserHabitAction(db, { senderEmail: 'Deals@Example.com', displayName: 'Weekly Deals', action: 'trash' })
          .newSuggestion ?? suggestion
    }
    expect(suggestion?.title).toContain('deals@example.com')
    expect(suggestion?.title).toContain('Weekly Deals')
    const res = await acceptHabitSuggestion(db, secrets, suggestion!.id)
    expect(res.ok).toBe(true)
    expect(res.rule?.conditions).toEqual({ fromContains: 'deals@example.com' })
    expect(res.rule?.actions).toEqual([{ type: 'trash' }])
  })

  it('refuses a stored single-sender suggestion whose address is a bare domain or missing', async () => {
    for (const senderEmail of ['@example.com', undefined]) {
      const id = `sug-${senderEmail ?? 'none'}`
      db.upsertHabitSuggestion({
        id,
        kind: 'sender_archive',
        patternKey: `sender_archive:${id}`,
        senderEmail,
        title: 'Auto-archive Weekly Deals',
        reason: 'test',
        rulePrompt: 'Archive emails from @example.com',
        sampleCount: 3,
        confidence: 1,
        status: 'pending',
        createdAt: Date.now()
      })
      const res = await acceptHabitSuggestion(db, secrets, id)
      expect(res.ok).toBe(false)
    }
    expect(db.listAutopilotRules()).toEqual([])
  })
})

describe('sign-in codes on threads', () => {
  it('takes the code from the newest message only and clears it when a newer message has none', () => {
    const { id: accountId } = addAccount('acc-code', 'imap')
    const threadId = 'acc-code|thread-1'
    addMessage({ accountId, threadId, date: Date.now() - 5 * HOUR })
    expect(db.getThreadDetail(threadId)?.signInCode).toBeUndefined()

    addMessage({ accountId, threadId, date: Date.now() - 4 * HOUR, signInCode: '123456' })
    expect(db.getThreadDetail(threadId)?.signInCode).toBe('123456')

    // An older message that arrives late does not set the code
    addMessage({ accountId, threadId, date: Date.now() - 6 * HOUR, signInCode: '999999' })
    expect(db.getThreadDetail(threadId)?.signInCode).toBe('123456')

    addMessage({ accountId, threadId, date: Date.now() - 3 * HOUR })
    expect(db.getThreadDetail(threadId)?.signInCode).toBeUndefined()
  })
})

describe('Autopilot acts on whole threads only when every message fits', () => {
  const rule = (id: string, conditions: AutopilotRule['conditions'], actions: AutopilotRule['actions']): AutopilotRule => ({
    id,
    name: id,
    prompt: id,
    enabled: true,
    conditions,
    actions,
    runCount: 0,
    lastRunAt: null,
    createdAt: Date.now()
  })
  // A real conversation that a later message carrying a code joined, and a thread that is only the code
  const codeThreads = (prefix: string): { joined: string; codeOnly: string } => {
    const { id: accountId } = addAccount(`${prefix}-acc`, 'imap')
    const joined = `${prefix}|joined`
    addMessage({ accountId, threadId: joined, from: { name: 'Vendor', email: 'vendor@example.com' }, date: Date.now() - 5 * HOUR })
    addMessage({
      accountId,
      threadId: joined,
      from: { name: 'Vendor', email: 'vendor@example.com' },
      date: Date.now() - 4 * HOUR,
      signInCode: '123456'
    })
    const codeOnly = `${prefix}|code-only`
    addMessage({ accountId, threadId: codeOnly, from: { name: 'Bank', email: 'codes@example.com' }, signInCode: '654321' })
    return { joined, codeOnly }
  }

  it('2FA auto-clean leaves a conversation alone when one of its messages has no code', async () => {
    const { joined, codeOnly } = codeThreads('clean')
    const s = db.getSettings()
    db.saveSettings({ ...s, autopilot: { ...s.autopilot, autoClean2FAHours: 1 } })
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(joined)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(codeOnly)?.folderRole).toBe('archive')
  })

  it('a sign-in code rule acts only on threads where every message carries a code', async () => {
    const { joined, codeOnly } = codeThreads('coderule')
    db.upsertAutopilotRule(rule('coderule-trash', { hasSignInCode: true }, [{ type: 'trash' }, { type: 'star' }]))
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(joined)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(joined)?.isStarred).toBe(false)
    expect(db.getThreadDetail(codeOnly)?.folderRole).toBe('trash')
  })

  it('a move rule skips a thread that holds mail from another sender, but still stars it', async () => {
    const { id: accountId } = addAccount('mixed-acc', 'imap')
    const mixed = 'mixed|thread'
    addMessage({ accountId, threadId: mixed, from: { name: 'Bank', email: 'alerts@example.org' }, date: Date.now() - 5 * HOUR })
    addMessage({ accountId, threadId: mixed, from: { name: 'News', email: 'news@example.com' }, date: Date.now() - 4 * HOUR })
    const plain = 'mixed|plain'
    addMessage({ accountId, threadId: plain, from: { name: 'News', email: 'news@example.com' } })
    db.upsertAutopilotRule(rule('mixed-archive', { fromContains: 'news@example.com' }, [{ type: 'archive' }, { type: 'star' }]))
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(mixed)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(mixed)?.isStarred).toBe(true)
    expect(db.getThreadDetail(plain)?.folderRole).toBe('archive')
  })

  it("a move rule still acts on a thread the user replied to, since the user's own mail is not another sender", async () => {
    const { id: accountId } = addAccount('answered-acc', 'imap')
    const answered = 'answered|thread'
    addMessage({ accountId, threadId: answered, from: { name: 'News', email: 'news@example.com' }, date: Date.now() - 6 * HOUR })
    addMessage({
      accountId,
      threadId: answered,
      from: { name: 'Me', email: 'me@example.com' },
      to: [{ name: 'News', email: 'news@example.com' }],
      isSent: true,
      isRead: true,
      folderRole: 'sent',
      folderName: 'Sent',
      date: Date.now() - 5 * HOUR
    })
    addMessage({ accountId, threadId: answered, from: { name: 'News', email: 'news@example.com' }, date: Date.now() - 4 * HOUR })
    db.upsertAutopilotRule(rule('answered-archive', { fromContains: 'news@example.com' }, [{ type: 'archive' }]))
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(answered)?.folderRole).toBe('archive')
  })
})

describe('Autopilot rules and mail that joins a thread later', () => {
  const trashRule: AutopilotRule = {
    id: 'shop-trash',
    name: 'Trash shop mail',
    prompt: 'Trash shop mail',
    enabled: true,
    conditions: { fromContains: '@shop.example.com' },
    actions: [{ type: 'trash' }],
    runCount: 0,
    lastRunAt: null,
    createdAt: Date.now()
  }
  const shop = { name: 'Shop', email: 'deals@shop.example.com' }
  type Moves = Parameters<typeof runAutopilotPass>[3]

  it('runs again when a second copy of a mailing joins a thread the rule already trashed', async () => {
    const { id: accountId } = addAccount('twice-acc', 'imap')
    const threadId = 'twice|thread'
    const first = addMessage({ accountId, threadId, from: shop, messageIdHeader: '<copy-1@shop.example.com>' })
    db.upsertAutopilotRule(trashRule)
    const remote = vi.fn(async () => {})
    const syncManager = { syncThreadMutationToRemote: remote } as unknown as Moves

    await runAutopilotPass(db, secrets, () => {}, syncManager)
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('trash')

    // The sender's second copy arrives after the rule ran and brings the thread back to the Inbox
    // (a thread stays where it was just moved for 90 seconds; the copy here arrives after that)
    ;(db as unknown as { recentMutations: Map<string, unknown> }).recentMutations.clear()
    const second = addMessage({ accountId, threadId, from: shop, messageIdHeader: '<copy-2@shop.example.com>' })
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('inbox')

    await runAutopilotPass(db, secrets, () => {}, syncManager)
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('trash')
    expect(db.listAutopilotLogs().filter((l) => l.threadId === threadId)).toHaveLength(2)
    // Only the new copy is sent to the server's Trash; trashing the copy already there would delete it for good
    const secondCall = remote.mock.calls[1] as unknown as [string[], string, string, { messageFolders: { id: string }[] }[]]
    expect(secondCall[3][0].messageFolders.map((m) => m.id)).toEqual([second.id])
    expect(secondCall[3][0].messageFolders.map((m) => m.id)).not.toContain(first.id)
  })

  it('leaves a thread alone when the user moved it back and no new mail arrived', async () => {
    const { id: accountId } = addAccount('rescued-acc', 'imap')
    const threadId = 'rescued|thread'
    addMessage({ accountId, threadId, from: shop, messageIdHeader: '<only@shop.example.com>' })
    db.upsertAutopilotRule(trashRule)
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('trash')

    db.moveThreads([threadId], 'inbox', 'Inbox')
    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('inbox')
    // Still true after a restart, when only the stored log is left to say the rule has been here
    expect(db.hasAutopilotProcessed(trashRule.id, threadId, db.getThreadInboundMessageKeys(threadId))).toBe(true)
  })
})

describe('Learned bundle rules and unknown-sender opt-in', () => {
  const stubAiYes = () => {
    const s = db.getSettings()
    db.saveSettings({
      ...s,
      ai: { ...s.ai, provider: 'local-openai', localOpenAiUrl: 'http://fileserver:8080' }
    })
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'local-model' }] }))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'YES' } }] }))
    })
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('accepting a cold_outreach bundle_archive suggestion enables allowUnknownSenders and archives unknown-sender matches with undo', async () => {
    stubAiYes()
    const { id: accountId } = addAccount('bundle-acc', 'imap')
    let suggestionId = ''
    for (let i = 1; i <= 5; i++) {
      const { newSuggestion } = recordUserHabitAction(db, {
        senderEmail: `sales${i}@cold.invalid`,
        action: 'archive',
        bundle: 'cold_outreach',
        hadOpened: false
      })
      if (newSuggestion) suggestionId = newSuggestion.id
    }
    expect(suggestionId).toBeTruthy()

    const accepted = await acceptHabitSuggestion(db, secrets, suggestionId)
    expect(accepted.ok).toBe(true)
    expect(accepted.rule?.enabled).toBe(true)
    expect(accepted.rule?.allowUnknownSenders).toBe(true)
    expect(db.listAutopilotRules().find((r) => r.id === accepted.rule?.id)?.allowUnknownSenders).toBe(true)

    const threadId = 'bundle|cold-thread'
    addMessage({
      accountId,
      threadId,
      from: { name: 'New SDR', email: 'sdr@new-cold-sender.invalid' },
      subject: 'Quick 15 min intro?'
    })

    const res = await runAutopilotPass(db, secrets, () => {})
    expect(res.actionsTaken).toBe(1)
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('archive')

    const logs = db.listAutopilotLogs().filter((l) => l.threadId === threadId)
    expect(logs).toHaveLength(1)
    expect(logs[0].undoAction).toBe('restoreInbox')
    expect(db.listAutopilotRules().find((r) => r.id === accepted.rule?.id)?.runCount).toBe(1)
  })

  it('skips archive and moveToFolder on security, action, and vip threads even when allowUnknownSenders is true', async () => {
    stubAiYes()
    const { id: accountId } = addAccount('safety-acc', 'imap')
    const now = Date.now()
    const ruleId = 'opted-in-bundle-rule'
    db.upsertAutopilotRule({
      id: ruleId,
      name: 'Auto-archive cold outreach',
      prompt: 'Archive cold outreach',
      enabled: true,
      conditions: { aiPrompt: 'Is this cold outreach?' },
      actions: [{ type: 'archive' }, { type: 'moveToFolder', folderName: 'Outreach' }],
      runCount: 0,
      lastRunAt: null,
      createdAt: now,
      source: 'learned',
      allowUnknownSenders: true
    })

    const secThread = 'safety|security-thread'
    addMessage({ accountId, threadId: secThread, from: { name: 'Bank', email: 'alerts@bank.invalid' }, date: now })
    db.upsertThreadAiMeta({
      threadId: secThread,
      bundle: 'security',
      urgency: 'high',
      needsReply: false,
      autoDraftWorthy: false,
      replyConfidence: 0,
      aiReason: 'Security alert',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: [ruleId],
      classifiedMsgAt: now,
      modelLabel: 'local-model',
      updatedAt: now
    })

    const actThread = 'safety|action-thread'
    addMessage({ accountId, threadId: actThread, from: { name: 'Ops', email: 'ops@vendor.invalid' }, date: now })
    db.upsertThreadAiMeta({
      threadId: actThread,
      bundle: 'action',
      urgency: 'normal',
      needsReply: true,
      autoDraftWorthy: false,
      replyConfidence: 0.9,
      aiReason: 'Action required',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: [ruleId],
      classifiedMsgAt: now,
      modelLabel: 'local-model',
      updatedAt: now
    })

    const vipThread = 'safety|vip-thread'
    addMessage({ accountId, threadId: vipThread, from: { name: 'VIP', email: 'ceo@partner.invalid' }, date: now })
    db.upsertSenderProfile({
      senderEmail: 'ceo@partner.invalid',
      senderDomain: 'partner.invalid',
      displayName: 'VIP',
      totalSeen: 5,
      repliedCount: 0,
      starredCount: 2,
      archivedUnreadCount: 0,
      trashedUnreadCount: 0,
      draftAcceptedCount: 0,
      draftDismissedCount: 0,
      movedFolders: {},
      preference: 'vip',
      preferenceLocked: true,
      lastRepliedAt: null,
      updatedAt: now
    })

    await runAutopilotPass(db, secrets, () => {})
    expect(db.getThreadDetail(secThread)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(actThread)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(vipThread)?.folderRole).toBe('inbox')
  })

  it('tracks unknownSenderBlockedCount when allowUnknownSenders is false and acts after opt-in', async () => {
    stubAiYes()
    const { id: accountId } = addAccount('blocked-acc', 'imap')
    const threadId = 'blocked|recruit-thread'
    addMessage({
      accountId,
      threadId,
      from: { name: 'Recruiter', email: 'recruiter@agency.invalid' },
      subject: 'Exciting role'
    })

    const ruleId = 'manual-ai-only'
    const manualRule: AutopilotRule = {
      id: ruleId,
      name: 'Archive recruiting pitches',
      prompt: 'Archive recruiting pitches',
      enabled: true,
      conditions: { aiPrompt: 'Is this a recruiting pitch?' },
      actions: [{ type: 'archive' }],
      runCount: 0,
      lastRunAt: null,
      createdAt: Date.now(),
      source: 'manual',
      allowUnknownSenders: false
    }
    db.upsertAutopilotRule(manualRule)

    const broadcast = vi.fn()
    const pass1 = await runAutopilotPass(db, secrets, broadcast)
    expect(pass1.actionsTaken).toBe(0)
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('inbox')
    expect(db.listAutopilotRules().find((r) => r.id === ruleId)?.unknownSenderBlockedCount).toBe(1)
    expect(broadcast).toHaveBeenCalledTimes(1)

    // User opts in via rule update
    db.upsertAutopilotRule({ ...manualRule, allowUnknownSenders: true })
    expect(db.listAutopilotRules().find((r) => r.id === ruleId)?.unknownSenderBlockedCount).toBe(0)

    const pass2 = await runAutopilotPass(db, secrets, broadcast)
    expect(pass2.actionsTaken).toBe(1)
    expect(db.getThreadDetail(threadId)?.folderRole).toBe('archive')
    expect(db.listAutopilotRules().find((r) => r.id === ruleId)?.runCount).toBe(1)
  })
})

describe('inline images of IMAP mail', () => {
  const imageMessage = (prefix: string, count: number, partSize: number): string => {
    imap.connections = 0
    imap.fetchQueries = []
    imap.downloads = []
    const { id: accountId } = addAccount(`${prefix}-acc`, 'imap')
    const threadId = `${prefix}|thread`
    const msgId = `${prefix}-msg`
    const attachments: Attachment[] = []
    const childNodes: unknown[] = [{ part: '1', type: 'text/html', size: 500 }]
    for (let i = 0; i < count; i++) {
      // Unnamed inline parts are stored under a made-up name, so only the Content-ID can find them again
      attachments.push({
        id: `${msgId}|att-${i}`,
        messageId: msgId,
        filename: `attachment-${i}`,
        mimeType: 'image/png',
        size: 10,
        contentId: `X${i}@example.invalid`,
        isInline: true
      })
      childNodes.push({ part: String(i + 2), type: 'image/png', id: `<X${i}@example.invalid>`, size: partSize })
      imap.parts.set(String(i + 2), Buffer.from(`image-${i}`))
    }
    childNodes.push({ part: String(count + 2), type: 'application/octet-stream', size: 30 * 1024 * 1024 })
    imap.structure = { type: 'multipart/related', childNodes }
    addMessage({
      id: msgId,
      accountId,
      threadId,
      remoteId: '7',
      bodyHtml: attachments.map((_, i) => `<img src="CID:X${i}@example.invalid">`).join(''),
      hasAttachments: true,
      attachments
    })
    return threadId
  }

  it('downloads only the referenced image parts, once each, over one connection', async () => {
    const threadId = imageMessage('cid-all', 20, 100)
    const detail = await resolveInlineCidImagesForThread(db.getThreadDetail(threadId), db, secrets)
    expect(imap.connections).toBe(1)
    expect(imap.fetchQueries).toEqual([{ bodyStructure: true }])
    expect(imap.downloads).toHaveLength(20)
    expect(imap.downloads).not.toContain('22')
    const html = detail!.messages[0].bodyHtml
    expect(html.match(/data:image\/png;base64,/g)).toHaveLength(20)
    expect(html).toContain(`data:image/png;base64,${Buffer.from('image-3').toString('base64')}`)
    expect(db.getThreadDetail(threadId)!.messages[0].bodyHtml).toBe(html)
  })

  it('never downloads a part that is too large and does not try again on the next open', async () => {
    const threadId = imageMessage('cid-big', 1, 50 * 1024 * 1024)
    await resolveInlineCidImagesForThread(db.getThreadDetail(threadId), db, secrets)
    expect(imap.downloads).toEqual([])
    expect(imap.connections).toBe(1)
    const again = await resolveInlineCidImagesForThread(db.getThreadDetail(threadId), db, secrets)
    expect(imap.connections).toBe(1)
    expect(again!.messages[0].bodyHtml).toContain('CID:X0@example.invalid')
  })

  it('a second open while the first is still loading waits for it', async () => {
    const threadId = imageMessage('cid-twice', 2, 100)
    const [a, b] = await Promise.all([
      resolveInlineCidImagesForThread(db.getThreadDetail(threadId), db, secrets),
      resolveInlineCidImagesForThread(db.getThreadDetail(threadId), db, secrets)
    ])
    expect(imap.connections).toBe(1)
    expect(imap.downloads).toHaveLength(2)
    expect(a!.messages[0].bodyHtml).toBe(b!.messages[0].bodyHtml)
  })
})

describe.runIf(process.platform === 'win32')('removing a draft after sending (Classic Outlook)', () => {
  const deleteLog = (): string => join(dir, 'deleted.txt')
  const deleteScriptRan = (): boolean => ps.scripts.some((s) => s.includes('$entryIds = ConvertFrom-Json'))

  it('the delete script removes the item only when it is in the Drafts folder', async () => {
    const account = { id: 'o1', provider: 'outlook-local', email: 'me@example.com' } as Account
    process.env.FAKE_DELETE_LOG = deleteLog()
    process.env.FAKE_PARENT_ID = 'folder-3'
    await mutateOutlookComMessages(account, { entryIds: ['entry-1'], action: 'deleteDraft' })
    expect(existsSync(deleteLog())).toBe(false)

    process.env.FAKE_PARENT_ID = 'drafts-folder'
    await mutateOutlookComMessages(account, { entryIds: ['entry-1'], action: 'deleteDraft' })
    expect(existsSync(deleteLog())).toBe(true)
  }, 60_000)

  it('sending deletes the named draft only when it is a stored Drafts message of this account', async () => {
    const account = addAccount('outlook-acc', 'outlook-local')
    const inboxMsg = addMessage({ accountId: account.id, threadId: 'outlook-acc|inbox', remoteId: 'entry-inbox' })
    const draft = addMessage({
      accountId: account.id,
      threadId: 'outlook-acc|draft',
      remoteId: 'entry-draft',
      isDraft: true,
      folderRole: 'drafts',
      folderName: 'Drafts'
    })
    const manager = new SyncManager(db, secrets, () => {})
    manager.syncAccount = vi.fn(async () => ({ ok: true })) as unknown as typeof manager.syncAccount
    const send = { accountId: account.id, to: ['someone@example.invalid'], subject: 'Hi', bodyText: 'Hi', bodyHtml: '<p>Hi</p>' }

    ps.scripts = []
    expect((await manager.sendEmail({ ...send, draftRemoteId: inboxMsg.remoteId })).ok).toBe(true)
    expect(deleteScriptRan()).toBe(false)
    expect(db.getThreadDetail('outlook-acc|inbox')?.messages).toHaveLength(1)

    ps.scripts = []
    expect((await manager.sendEmail({ ...send, draftRemoteId: draft.remoteId })).ok).toBe(true)
    expect(deleteScriptRan()).toBe(true)
    expect(db.getThreadDetail('outlook-acc|draft')).toBeFalsy()
  }, 60_000)
})
