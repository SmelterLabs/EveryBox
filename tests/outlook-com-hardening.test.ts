import { EventEmitter } from 'events'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, SendEmailPayload } from '../src/shared/types'

const harness = vi.hoisted(() => ({
  fakeOutlook: '',
  spawnOverride: null as null | ((cmd: string, args: string[], opts: unknown) => unknown),
  execFileCalls: [] as Array<{ cmd: string; args: string[] }>,
  spawnCalls: [] as Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }>,
  taskkillCalls: [] as Array<{ cmd: string; args: string[] }>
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
      if (cmd.toLowerCase().includes('taskkill')) {
        harness.taskkillCalls.push({ cmd, args })
        cb?.(null, '', '')
        return undefined as unknown as ReturnType<typeof actual.execFile>
      }
      harness.execFileCalls.push({ cmd, args })
      if (harness.fakeOutlook) {
        const fileIdx = args.indexOf('-File')
        if (fileIdx >= 0 && args[fileIdx + 1]) {
          const scriptPath = args[fileIdx + 1]
          const original = readFileSync(scriptPath, 'utf8')
          if (!original.includes('$outlook = Get-OutlookApp')) {
            throw new Error('Expected script to contain "$outlook = Get-OutlookApp"')
          }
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
    },
    spawn: (cmd: string, args: string[], opts: Record<string, unknown>) => {
      harness.spawnCalls.push({ cmd, args, opts })
      if (harness.spawnOverride) {
        return harness.spawnOverride(cmd, args, opts)
      }
      const fileIdx = args.indexOf('-File')
      if (harness.fakeOutlook && fileIdx >= 0 && args[fileIdx + 1]) {
        const scriptPath = args[fileIdx + 1]
        const original = readFileSync(scriptPath, 'utf8')
        if (!original.includes('$outlook = Get-OutlookApp')) {
          throw new Error('Expected script to contain "$outlook = Get-OutlookApp"')
        }
        writeFileSync(scriptPath, original.replace('$outlook = Get-OutlookApp', harness.fakeOutlook), 'utf8')
      }
      return actual.spawn(cmd, args, opts as never)
    }
  }
})

const { GlassmailDB } = await import('../src/main/db/database')
const {
  enqueueOutlookCom,
  escapeHtmlText,
  mutateOutlookComMessages,
  normalizeOutlookContentId,
  runPowerShellJsonLines,
  sendOrSaveOutlookComMessage,
  syncOutlookComAccount
} = await import('../src/main/mail/outlook-com-sync')

const account: Account = {
  id: 'acc-outlook-1',
  provider: 'outlook-local',
  name: 'Work Account',
  email: 'user@example.com',
  color: '#2563eb',
  signatureHtml: '',
  isEnabled: true,
  syncStatus: 'idle'
}

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'everybox-outlook-hardening-'))
  harness.fakeOutlook = ''
  harness.spawnOverride = null
  harness.execFileCalls = []
  harness.spawnCalls = []
  harness.taskkillCalls = []
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
  delete process.env.EVERYBOX_MUTATION_LOG
  delete process.env.EVERYBOX_SEND_LOG
})

describe('Outlook COM queue serialization & diagnostics', () => {
  it('serializes concurrent tasks through enqueueOutlookCom and recovers after errors', async () => {
    let active = 0
    let maxActive = 0
    const order: string[] = []

    const makeTask = (label: string, delayMs: number, shouldFail = false) =>
      enqueueOutlookCom(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        order.push(`start:${label}`)
        await new Promise((r) => setTimeout(r, delayMs))
        order.push(`end:${label}`)
        active -= 1
        if (shouldFail) throw new Error(`boom:${label}`)
        return label
      })

    const results = await Promise.allSettled([
      makeTask('first', 30),
      makeTask('second', 20, true),
      makeTask('third', 10)
    ])

    expect(maxActive).toBe(1)
    expect(order).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third'
    ])
    expect(results[0]).toEqual({ status: 'fulfilled', value: 'first' })
    expect(results[1].status).toBe('rejected')
    expect(results[2]).toEqual({ status: 'fulfilled', value: 'third' })
  })

  it('serializes concurrent runPowerShellJsonLines calls, captures stderr, and kills the tree on timeout', async () => {
    let active = 0
    let maxActive = 0

    harness.spawnOverride = () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        pid: 42424,
        stdout,
        stderr,
        exitCode: null as number | null,
        kill: () => {
          stdout.end()
          stderr.end()
          setImmediate(() => child.emit('close', null))
          return true
        }
      })
      setTimeout(() => {
        stdout.write('{"ok":true}\r\n')
        stdout.end()
        stderr.end()
        child.exitCode = 0
        active -= 1
        child.emit('close', 0)
      }, 25)
      return child
    }

    const [r1, r2, r3] = await Promise.all([
      runPowerShellJsonLines('# 1', 5_000),
      runPowerShellJsonLines('# 2', 5_000),
      runPowerShellJsonLines('# 3', 5_000)
    ])
    expect(maxActive).toBe(1)
    expect(r1).toEqual([{ ok: true }])
    expect(r2).toEqual([{ ok: true }])
    expect(r3).toEqual([{ ok: true }])
    expect(harness.spawnCalls[0].opts.stdio).toEqual(['ignore', 'pipe', 'pipe'])

    // Verify stderr is captured and surfaced on non-zero exit
    harness.spawnOverride = () => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        pid: 42425,
        stdout,
        stderr,
        exitCode: null as number | null,
        kill: () => true
      })
      setImmediate(() => {
        stderr.write('COM RPC_E_SERVERCALL_RETRYLATER failure\r\n')
        stderr.end()
        stdout.end()
        child.exitCode = 1
        child.emit('close', 1)
      })
      return child
    }
    await expect(runPowerShellJsonLines('# err', 5_000)).rejects.toThrow(/RPC_E_SERVERCALL_RETRYLATER/)

    // Verify timeout invokes taskkill /T /F /PID on Windows
    harness.spawnOverride = () => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        pid: 98765,
        stdout,
        stderr,
        exitCode: null as number | null,
        kill: () => {
          stdout.end()
          stderr.end()
          setImmediate(() => child.emit('close', null))
          return true
        }
      })
      // Close stdout shortly after timeout so the promise settles after taskkill is called
      setTimeout(() => {
        stdout.end()
        stderr.end()
        child.emit('close', null)
      }, 120)
      return child
    }
    await expect(runPowerShellJsonLines('# hang', 40)).rejects.toThrow(/did not finish/)
    if (process.platform === 'win32') {
      expect(harness.taskkillCalls).toContainEqual(
        expect.objectContaining({
          args: ['/T', '/F', '/PID', '98765']
        })
      )
    }
  })
})

describe('HTML escaping & CID normalization helpers', () => {
  it('escapes HTML special characters cleanly', () => {
    expect(escapeHtmlText(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;'
    )
  })

  it('normalizes angle brackets and URL-encoded @ in Content-IDs', () => {
    expect(normalizeOutlookContentId('<image001.png@01DA1234.56789ABC>')).toBe('image001.png@01DA1234.56789ABC')
    expect(normalizeOutlookContentId('image001.png%4001DA1234.56789ABC')).toBe('image001.png@01DA1234.56789ABC')
    expect(normalizeOutlookContentId('%3Clogo%40example.com%3E')).toBe('logo@example.com')
  })
})

describe.runIf(process.platform === 'win32')('mutateOutlookComMessages — all action types', () => {
  function buildMutationFakeOutlook(itemParentId: string): string {
    return [
      `$script:logFile = $env:EVERYBOX_MUTATION_LOG`,
      `function Write-Log($entry) { Add-Content -LiteralPath $script:logFile -Value $entry }`,
      `$script:archiveFolder = New-Object psobject -Property @{ Name = 'Archive'; FolderPath = '\\\\user@example.com\\Archive'; EntryID = 'folder-archive'; Folders = @() }`,
      `$script:projectsFolder = New-Object psobject -Property @{ Name = 'Projects'; FolderPath = '\\\\user@example.com\\Projects'; EntryID = 'folder-projects'; Folders = @(New-Object psobject -Property @{ Name = 'Invoices'; FolderPath = '\\\\user@example.com\\Projects\\Invoices'; EntryID = 'folder-invoices'; Folders = @() }) }`,
      `$script:inboxFolder = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\user@example.com\\Inbox'; EntryID = 'folder-inbox'; Folders = @() }`,
      `$script:deletedFolder = New-Object psobject -Property @{ Name = 'Deleted Items'; FolderPath = '\\\\user@example.com\\Deleted Items'; EntryID = 'folder-deleted'; Folders = @() }`,
      `$script:draftsFolder = New-Object psobject -Property @{ Name = 'Drafts'; FolderPath = '\\\\user@example.com\\Drafts'; EntryID = 'folder-drafts'; Folders = @() }`,
      `$script:junkFolder = New-Object psobject -Property @{ Name = 'Junk Email'; FolderPath = '\\\\user@example.com\\Junk Email'; EntryID = 'folder-junk'; Folders = @() }`,
      `$script:rootFolder = New-Object psobject -Property @{ Name = 'Root'; FolderPath = '\\\\user@example.com'; Folders = @($script:archiveFolder, $script:projectsFolder, $script:inboxFolder) }`,
      `$script:movedItem = New-Object psobject -Property @{ EntryID = 'moved-1' }`,
      `$script:movedItem | Add-Member -MemberType ScriptMethod -Name Delete -Value { Write-Log 'moved:delete' }`,
      `$script:item = New-Object psobject -Property @{ EntryID = 'entry-1'; UnRead = $true; FlagStatus = 0; Parent = (New-Object psobject -Property @{ EntryID = '${itemParentId}' }) }`,
      `$script:item | Add-Member -MemberType ScriptMethod -Name Save -Value { Write-Log "save:unread=$($this.UnRead):flag=$($this.FlagStatus)" }`,
      `$script:item | Add-Member -MemberType ScriptMethod -Name Delete -Value { Write-Log 'delete' }`,
      `$script:item | Add-Member -MemberType ScriptMethod -Name Move -Value { param($dest) Write-Log "move:$($dest.Name)"; return $script:movedItem }`,
      `$script:store = New-Object psobject -Property @{ StoreID = 'store-1'; DisplayName = 'user@example.com' }`,
      `$script:store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { $script:rootFolder }`,
      `$script:store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 3) { $script:deletedFolder } elseif ($id -eq 6) { $script:inboxFolder } elseif ($id -eq 16) { $script:draftsFolder } elseif ($id -eq 23) { $script:junkFolder } else { $null } }`,
      `$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'user@example.com'; DeliveryStore = $script:store }); Stores = @($script:store) }`,
      `$script:locked = New-Object psobject -Property @{ Parent = (New-Object psobject -Property @{ EntryID = 'folder-inbox' }) }`,
      `$script:locked | Add-Member -MemberType ScriptMethod -Name Delete -Value { throw 'The item is locked.' }`,
      `$script:filed = New-Object psobject -Property @{ Parent = (New-Object psobject -Property @{ EntryID = 'folder-projects' }) }`,
      `$script:filed | Add-Member -MemberType ScriptMethod -Name Move -Value { throw 'Cannot move the items.' }`,
      `$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($eid, $sid) if ($eid -eq 'gone') { throw 'The operation failed. An object cannot be found.' }; if ($eid -eq 'locked') { $script:locked } elseif ($eid -eq 'filed') { $script:filed } else { $script:item } }`,
      `$script:fakeNs | Add-Member -MemberType ScriptMethod -Name CompareEntryIDs -Value { param($a, $b) return ([string]$a -eq [string]$b) }`,
      `$outlook = New-Object psobject`,
      `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }`
    ].join('\r\n')
  }

  async function runAction(
    opts: Parameters<typeof mutateOutlookComMessages>[1],
    itemParentId = 'folder-inbox'
  ): Promise<string[]> {
    const logPath = join(tempDir, `mut-${opts.action}-${Math.random().toString(36).slice(2)}.log`)
    writeFileSync(logPath, '', 'utf8')
    process.env.EVERYBOX_MUTATION_LOG = logPath
    harness.fakeOutlook = buildMutationFakeOutlook(itemParentId)
    await mutateOutlookComMessages(account, opts)
    return readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  }

  it('archives messages into the Archive folder instead of no-oping', async () => {
    expect(await runAction({ entryIds: ['entry-1'], action: 'archive' })).toEqual(['move:Archive'])
  }, 30_000)

  it('trashes messages via Delete() instead of no-oping', async () => {
    expect(await runAction({ entryIds: ['entry-1'], action: 'trash' })).toEqual(['delete'])
  }, 30_000)

  it('handles read, unread, star, unstar, move, delete, and deleteDraft actions', async () => {
    expect(await runAction({ entryIds: ['entry-1'], action: 'read' })).toEqual(['save:unread=False:flag=0'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'unread' })).toEqual(['save:unread=True:flag=0'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'star' })).toEqual(['save:unread=True:flag=2'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'unstar' })).toEqual(['save:unread=True:flag=0'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'move', targetFolderName: 'Projects' })).toEqual([
      'move:Projects'
    ])
    expect(await runAction({ entryIds: ['entry-1'], action: 'delete' })).toEqual([
      'move:Deleted Items',
      'moved:delete'
    ])
    expect(await runAction({ entryIds: ['entry-1'], action: 'deleteDraft' }, 'folder-drafts')).toEqual(['delete'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'deleteDraft' }, 'folder-inbox')).toEqual([])
  }, 60_000)

  it('finds a folder inside another by its own name', async () => {
    expect(await runAction({ entryIds: ['entry-1'], action: 'move', targetFolderName: 'Invoices' })).toEqual(['move:Invoices'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'move', targetFolderName: 'Projects/Invoices' })).toEqual(['move:Invoices'])
  }, 60_000)

  it('leaves a message that is already in the folder it is moved to, which Outlook refuses to move', async () => {
    const filed = await runAction({ entryIds: ['entry-1', 'filed'], action: 'move', targetFolderName: 'Projects' })
    expect(filed).toEqual(['move:Projects'])
    expect(await runAction({ entryIds: ['entry-1'], action: 'archive' }, 'folder-archive')).toEqual([])
  }, 60_000)

  it('says so when the folder is not there or Outlook refuses, and passes over a message that is gone', async () => {
    const run = (action: 'move' | 'trash' | 'read', id = 'entry-1', targetFolderName?: string) => runAction({ entryIds: [id], action, targetFolderName })
    await expect(run('move', 'entry-1', 'Nowhere')).rejects.toThrow(/"Nowhere" was not found/)
    await expect(run('trash', 'locked')).rejects.toThrow(/item is locked/)
    expect(await run('read', 'gone')).toEqual([])
  }, 60_000)
})

describe.runIf(process.platform === 'win32')('Outlook draft upsert, HTML escaping, reply headers & attachment safety', () => {
  function buildSendFakeOutlook(opts?: { throwOnAttach?: boolean; remoteSourceMissing?: boolean }): string {
    const throwFlag = opts?.throwOnAttach ? '$true' : '$false'
    const remoteGet = opts?.remoteSourceMissing
      ? '$null'
      : 'if ($eid -eq "draft-existing-1") { $script:existingDraft } elseif ($eid -eq "remote-src-1") { $script:remoteSrc } else { $null }'

    return [
      `Add-Type -TypeDefinition @'`,
      `using System;`,
      `using System.Collections.Generic;`,
      `public class FakePropAccessor {`,
      `  public Dictionary<string, string> Props = new Dictionary<string, string>();`,
      `  public void SetProperty(string tag, object val) { Props[tag] = val == null ? "" : val.ToString(); }`,
      `}`,
      `public class FakeAttCollection {`,
      `  public bool ThrowOnAdd = false;`,
      `  public List<string> Added = new List<string>();`,
      `  public int Count { get { return Added.Count; } }`,
      `  public object Add(string path) { if (ThrowOnAdd) throw new Exception("disk error"); Added.Add(path); return path; }`,
      `  public void Remove(int index) { if (index >= 1 && index <= Added.Count) Added.RemoveAt(index - 1); }`,
      `}`,
      `public class FakeMail {`,
      `  public string EntryID;`,
      `  public string To;`,
      `  public string CC;`,
      `  public string BCC;`,
      `  public string Subject;`,
      `  public string HTMLBody;`,
      `  public object Parent;`,
      `  public object SendUsingAccount { get; set; }`,
      `  public FakePropAccessor PropertyAccessor = new FakePropAccessor();`,
      `  public FakeAttCollection Attachments = new FakeAttCollection();`,
      `  public int SaveCount = 0;`,
      `  public int SendCount = 0;`,
      `  public Action OnCommit;`,
      `  public void Save() { SaveCount++; if (OnCommit != null) OnCommit(); }`,
      `  public void Send() { SendCount++; if (OnCommit != null) OnCommit(); }`,
      `}`,
      `'@ -ErrorAction SilentlyContinue`,
      `$script:createdCount = 0`,
      `$script:draftsFolder = New-Object psobject -Property @{ EntryID = 'folder-drafts' }`,
      `$script:existingDraft = New-Object FakeMail`,
      `$script:existingDraft.EntryID = 'draft-existing-1'`,
      `$script:existingDraft.Parent = $script:draftsFolder`,
      `$script:existingDraft.Attachments.Added.Add('old-attachment.txt')`,
      `$script:existingDraft.Attachments.ThrowOnAdd = ${throwFlag}`,
      `$script:newMail = New-Object FakeMail`,
      `$script:newMail.EntryID = 'draft-new-1'`,
      `$script:newMail.Attachments.ThrowOnAdd = ${throwFlag}`,
      `$script:writeSummary = {`,
      `  $m = if ($script:existingDraft.SaveCount -gt 0 -or $script:existingDraft.SendCount -gt 0) { $script:existingDraft } else { $script:newMail }`,
      `  $summary = @{`,
      `    createdCount = $script:createdCount`,
      `    saveCount    = $m.SaveCount`,
      `    sendCount    = $m.SendCount`,
      `    htmlBody     = $m.HTMLBody`,
      `    cc           = $m.CC`,
      `    inReplyTo    = if ($m.PropertyAccessor.Props.ContainsKey('http://schemas.microsoft.com/mapi/proptag/0x1042001F')) { $m.PropertyAccessor.Props['http://schemas.microsoft.com/mapi/proptag/0x1042001F'] } else { '' }`,
      `    references   = if ($m.PropertyAccessor.Props.ContainsKey('http://schemas.microsoft.com/mapi/proptag/0x1039001F')) { $m.PropertyAccessor.Props['http://schemas.microsoft.com/mapi/proptag/0x1039001F'] } else { '' }`,
      `    attachments  = @($m.Attachments.Added)`,
      `  }`,
      `  Set-Content -LiteralPath $env:EVERYBOX_SEND_LOG -Value (ConvertTo-Json -InputObject $summary -Compress)`,
      `}`,
      `$script:existingDraft.OnCommit = $script:writeSummary`,
      `$script:newMail.OnCommit = $script:writeSummary`,
      `& $script:writeSummary`,
      `$script:store = New-Object psobject -Property @{ StoreID = 'store-1'; DisplayName = 'user@example.com' }`,
      `$script:store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 16) { $script:draftsFolder } else { $null } }`,
      `$script:remoteAtt = New-Object psobject -Property @{ FileName = 'report.pdf' }`,
      `$script:remoteAtt | Add-Member -MemberType ScriptMethod -Name SaveAsFile -Value { param($p) Set-Content -LiteralPath $p -Value 'pdf-bytes' }`,
      `$script:remoteAtts = New-Object psobject -Property @{ Count = 1 }`,
      `$script:remoteAtts | Add-Member -MemberType ScriptMethod -Name Item -Value { param($i) $script:remoteAtt }`,
      `$script:remoteSrc = New-Object psobject -Property @{ Attachments = $script:remoteAtts }`,
      `$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'user@example.com'; DeliveryStore = $script:store }); Stores = @($script:store) }`,
      `$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($eid, $sid) ${remoteGet} }`,
      `$script:fakeNs | Add-Member -MemberType ScriptMethod -Name CompareEntryIDs -Value { param($a, $b) return ([string]$a -eq [string]$b) }`,
      `$outlook = New-Object psobject`,
      `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }`,
      `$outlook | Add-Member -MemberType ScriptMethod -Name CreateItem -Value { param($t) $script:createdCount++; $script:newMail }`
    ].join('\r\n')
  }

  it('updates an existing draft in-place by EntryID instead of creating duplicates', async () => {
    const logPath = join(tempDir, 'draft-upsert.json')
    process.env.EVERYBOX_SEND_LOG = logPath
    harness.fakeOutlook = buildSendFakeOutlook()

    const payload: SendEmailPayload = {
      accountId: account.id,
      to: ['recipient@example.invalid'],
      subject: 'Updated Draft',
      bodyHtml: '',
      bodyText: 'Line 1 <tag> & "quote"\nLine 2',
      draftRemoteId: 'draft-existing-1'
    }

    const res = await sendOrSaveOutlookComMessage(account, payload, 'draft')
    expect(res).toEqual({ ok: true, draftRemoteId: 'draft-existing-1' })

    const summary = JSON.parse(readFileSync(logPath, 'utf8'))
    expect(summary.createdCount).toBe(0)
    expect(summary.saveCount).toBe(1)
    expect(summary.sendCount).toBe(0)
    expect(summary.htmlBody).toContain('<p style="margin: 0 0 12px 0;">Line 1 &lt;tag&gt; &amp; "quote"<br>Line 2</p>')
    expect(summary.attachments).toEqual([])
  }, 30_000)

  it('sets In-Reply-To and References MAPI properties on replies and attaches valid local + remote files', async () => {
    const logPath = join(tempDir, 'reply-send.json')
    const localFile = join(tempDir, 'notes.txt')
    writeFileSync(localFile, 'hello', 'utf8')
    process.env.EVERYBOX_SEND_LOG = logPath
    harness.fakeOutlook = buildSendFakeOutlook()

    const payload: SendEmailPayload = {
      accountId: account.id,
      to: ['recipient@example.invalid'],
      subject: 'Re: Thread',
      bodyHtml: '<p>Reply</p>',
      bodyText: 'Reply',
      replyToMessageId: '<parent-123@example.invalid>',
      attachments: [
        { id: 'a1', filename: 'notes.txt', mimeType: 'text/plain', size: 5, localPath: localFile },
        {
          id: 'a2',
          filename: 'report.pdf',
          mimeType: 'application/pdf',
          size: 9,
          remoteMessageId: 'remote-src-1',
          remoteAttachmentId: '1'
        }
      ]
    }

    const res = await sendOrSaveOutlookComMessage(account, payload, 'send')
    expect(res).toEqual({ ok: true })

    const summary = JSON.parse(readFileSync(logPath, 'utf8'))
    expect(summary.createdCount).toBe(1)
    expect(summary.sendCount).toBe(1)
    expect(summary.inReplyTo).toBe('<parent-123@example.invalid>')
    expect(summary.references).toBe('<parent-123@example.invalid>')
    expect(summary.attachments).toHaveLength(2)
    expect(summary.attachments[0]).toBe(localFile)
    expect(summary.attachments[1]).toMatch(/report\.pdf$/i)
  }, 30_000)

  it('aborts loudly when a local attachment is missing, has no source, or fails to attach', async () => {
    // 1. Missing local file fails before PowerShell even runs
    const missingRes = await sendOrSaveOutlookComMessage(
      account,
      {
        accountId: account.id,
        to: ['recipient@example.invalid'],
        subject: 'Missing file',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        attachments: [
          {
            id: 'a-missing',
            filename: 'missing.pdf',
            mimeType: 'application/pdf',
            size: 100,
            localPath: join(tempDir, 'does-not-exist.pdf')
          }
        ]
      },
      'send'
    )
    expect(missingRes.ok).toBe(false)
    expect(missingRes.error).toMatch(/Could not read attachment "missing\.pdf"/)
    expect(harness.execFileCalls).toHaveLength(0)

    // 2. Attachment with neither localPath nor remoteMessageId aborts loudly
    const emptySourceRes = await sendOrSaveOutlookComMessage(
      account,
      {
        accountId: account.id,
        to: ['recipient@example.invalid'],
        subject: 'No source',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        attachments: [{ id: 'a-none', filename: 'orphan.pdf', mimeType: 'application/pdf', size: 100 }]
      },
      'send'
    )
    expect(emptySourceRes.ok).toBe(false)
    expect(emptySourceRes.error).toMatch(/orphan\.pdf/)
    expect(harness.execFileCalls).toHaveLength(0)

    // 3. Outlook COM Attachments.Add failure aborts loudly and never calls Send()
    const validFile = join(tempDir, 'locked.pdf')
    writeFileSync(validFile, 'pdf', 'utf8')
    const logPath = join(tempDir, 'attach-fail.json')
    process.env.EVERYBOX_SEND_LOG = logPath
    harness.fakeOutlook = buildSendFakeOutlook({ throwOnAttach: true })

    const comFailRes = await sendOrSaveOutlookComMessage(
      account,
      {
        accountId: account.id,
        to: ['recipient@example.invalid'],
        subject: 'Attach fail',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        attachments: [{ id: 'a-com', filename: 'locked.pdf', mimeType: 'application/pdf', size: 3, localPath: validFile }]
      },
      'send'
    )
    expect(comFailRes.ok).toBe(false)
    expect(comFailRes.error).toMatch(/Failed to attach 'locked\.pdf'/)
    const summary = JSON.parse(readFileSync(logPath, 'utf8'))
    expect(summary.sendCount).toBe(0)

    // 4. Remote attachment whose source message is missing aborts loudly and never calls Send()
    const remoteLogPath = join(tempDir, 'remote-fail.json')
    process.env.EVERYBOX_SEND_LOG = remoteLogPath
    harness.fakeOutlook = buildSendFakeOutlook({ remoteSourceMissing: true })

    const remoteFailRes = await sendOrSaveOutlookComMessage(
      account,
      {
        accountId: account.id,
        to: ['recipient@example.invalid'],
        subject: 'Remote fail',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        attachments: [
          {
            id: 'a-rem',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            size: 9,
            remoteMessageId: 'missing-msg-1',
            remoteAttachmentId: '1'
          }
        ]
      },
      'send'
    )
    expect(remoteFailRes.ok).toBe(false)
    expect(remoteFailRes.error).toMatch(/Could not find source message for attachment 'report\.pdf'/)
    const remoteSummary = JSON.parse(readFileSync(remoteLogPath, 'utf8'))
    expect(remoteSummary.sendCount).toBe(0)
  }, 45_000)
})

describe.runIf(process.platform === 'win32')('Outlook COM inline CID matching with angle brackets and %40', () => {
  it('matches bracketed and URL-encoded CIDs as inline images during sync', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'everybox-cid-db-'))
    const db = new GlassmailDB(dbDir)
    try {
      db.upsertAccount(account)
      harness.fakeOutlook = [
        `$att1Pa = New-Object psobject`,
        `$att1Pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) if ($t -like '*0x3712001F') { '<logo.png@01DA.1234>' } elseif ($t -like '*0x7FFE000B') { $true } else { '' } }`,
        `$att1 = New-Object psobject -Property @{ FileName = 'logo.png'; Size = 2048; PropertyAccessor = $att1Pa }`,
        `$att2Pa = New-Object psobject`,
        `$att2Pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) if ($t -like '*0x3712001F') { 'banner.jpg@01DA.5678' } elseif ($t -like '*0x7FFE000B') { $true } else { '' } }`,
        `$att2 = New-Object psobject -Property @{ FileName = 'banner.jpg'; Size = 4096; PropertyAccessor = $att2Pa }`,
        `$att3Pa = New-Object psobject`,
        `$att3Pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) '' }`,
        `$att3 = New-Object psobject -Property @{ FileName = 'invoice.pdf'; Size = 8192; PropertyAccessor = $att3Pa }`,
        `$atts = New-Object psobject -Property @{ Count = 3 }`,
        `$atts | Add-Member -MemberType ScriptMethod -Name Item -Value { param($i) if ($i -eq 1) { $att1 } elseif ($i -eq 2) { $att2 } else { $att3 } }`,
        `$mail = New-Object psobject -Property @{ Class = 43; EntryID = 'cid-entry-1'; ReceivedTime = (Get-Date); FlagStatus = 0; UnRead = $true; ConversationID = 'cid-conv-1'; SenderEmailType = 'SMTP'; SenderEmailAddress = 'sender@example.invalid'; SenderName = 'Sender'; Subject = 'CID Test'; Body = 'Plain'; HTMLBody = '<p><img src="cid:logo.png@01DA.1234"><img src="cid:banner.jpg%4001DA.5678"></p>'; Recipients = @(); Attachments = $atts }`,
        `$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\user@example.com\\Inbox'; UnReadItemCount = 1; Folders = @(); Items = @($mail) }`,
        `$store = New-Object psobject`,
        `$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }`,
        `$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }`,
        `$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'user@example.com'; DeliveryStore = $store }); Stores = @() }`,
        `$outlook = New-Object psobject`,
        `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }`
      ].join('\r\n')

      const res = await syncOutlookComAccount(account, db)
      expect(res.synced).toBe(1)

      const msg = db.getThreadDetail(`${account.id}|cid-conv-1`)!.messages[0]
      expect(msg.hasAttachments).toBe(true)
      const byName = new Map(msg.attachments.map((a) => [a.filename, a]))
      expect(byName.get('logo.png')).toMatchObject({ isInline: true, contentId: 'logo.png@01da.1234' })
      expect(byName.get('banner.jpg')).toMatchObject({ isInline: true, contentId: 'banner.jpg@01da.5678' })
      expect(byName.get('invoice.pdf')).toMatchObject({ isInline: false })
    } finally {
      ;(db as unknown as { db: { close(): void } }).db.close()
      rmSync(dbDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('extracts folded List-Unsubscribe transport headers during Classic Outlook sync so lists appear in Subscriptions', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'everybox-unsub-db-'))
    const db = new GlassmailDB(dbDir)
    try {
      db.upsertAccount(account)
      harness.fakeOutlook = [
        `$hdrs = "Received: from mail.example.invalid\`r\`nList-Unsubscribe: <mailto:unsub@news.example.invalid?subject=bye>,\`r\`n <https://news.example.invalid/unsubscribe/abc123>\`r\`nFrom: News <news@news.example.invalid>"`,
        `$pa = New-Object psobject`,
        `$pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) if ($t -like '*0x007D001F') { $hdrs } else { '' } }`,
        `$atts = New-Object psobject -Property @{ Count = 0 }`,
        `$mail = New-Object psobject -Property @{ Class = 43; EntryID = 'unsub-entry-1'; ReceivedTime = (Get-Date); FlagStatus = 0; UnRead = $true; ConversationID = 'unsub-conv-1'; SenderEmailType = 'SMTP'; SenderEmailAddress = 'news@news.example.invalid'; SenderName = 'Daily Digest'; Subject = 'Weekly Newsletter'; Body = 'Welcome to the weekly digest.'; HTMLBody = '<p>Welcome to the weekly digest.</p>'; Recipients = @(); Attachments = $atts; PropertyAccessor = $pa }`,
        `$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\user@example.com\\Inbox'; UnReadItemCount = 1; Folders = @(); Items = @($mail) }`,
        `$store = New-Object psobject`,
        `$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }`,
        `$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }`,
        `$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'user@example.com'; DeliveryStore = $store }); Stores = @() }`,
        `$outlook = New-Object psobject`,
        `$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }`
      ].join('\r\n')

      const res = await syncOutlookComAccount(account, db)
      expect(res.synced).toBe(1)

      const msg = db.getThreadDetail(`${account.id}|unsub-conv-1`)!.messages[0]
      expect(msg.unsubscribeUrl).toBe('https://news.example.invalid/unsubscribe/abc123')
      expect(msg.unsubscribeMailto).toBe('mailto:unsub@news.example.invalid?subject=bye')
      expect(msg.category).toBe('updates')

      const subs = db.listSubscriptions([account.id])
      expect(subs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            senderEmail: 'news@news.example.invalid',
            unsubscribeUrl: 'https://news.example.invalid/unsubscribe/abc123',
            unsubscribeMailto: 'mailto:unsub@news.example.invalid?subject=bye'
          })
        ])
      )
    } finally {
      db.close()
      rmSync(dbDir, { recursive: true, force: true })
    }
  }, 60_000)
})
