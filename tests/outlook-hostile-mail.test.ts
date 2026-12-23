import { EventEmitter } from 'events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message } from '../src/shared/types'

// The real scripts run in Windows PowerShell with Outlook replaced by stand-in objects, so nothing reaches Outlook.
const fake = vi.hoisted(() => ({ outlook: '', patch: (script: string) => script, scripts: [] as string[], child: null as null | (() => unknown) }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const standIn = (script: string): string => {
    if (!script.includes('$outlook = Get-OutlookApp')) throw new Error('script no longer opens Outlook where expected')
    fake.scripts.push(script)
    return fake.patch(script).replace('$outlook = Get-OutlookApp', () => fake.outlook)
  }
  const prepare = (args: string[]): string[] => {
    const encoded = args.indexOf('-EncodedCommand')
    const path = encoded >= 0 ? join(tmpdir(), `everybox-test-${Math.random().toString(36).slice(2)}.ps1`) : args[args.length - 1]
    const script = encoded >= 0 ? Buffer.from(args[encoded + 1], 'base64').toString('utf16le') : readFileSync(path, 'utf8')
    writeFileSync(path, `\uFEFF${standIn(script.replace(/^\uFEFF/, ''))}`, 'utf8')
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path]
  }
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: object) => (fake.child ? fake.child() : actual.spawn(cmd, prepare(args), opts as never)),
    execFile: (cmd: string, args: string[], opts: object, cb: never) =>
      actual.execFile(cmd, cmd.toLowerCase().includes('taskkill') ? args : prepare(args), opts as never, cb)
  }
})

const { GlassmailDB } = await import('../src/main/db/database')
const { deleteOutlookFolder, runPowerShellJsonLines, sendOrSaveOutlookComMessage, syncOutlookComAccount } = await import('../src/main/mail/outlook-com-sync')

const account = {
  id: 'acc', provider: 'outlook-local', name: 'Me', email: 'me@example.com', color: '#000000', signatureHtml: '', isEnabled: true, syncStatus: 'idle'
} as Account

let dir: string
let db: InstanceType<typeof GlassmailDB>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-outlook-hostile-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  fake.patch = (script) => script
  fake.scripts = []
  fake.child = null
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

const PROPS = {
  fromName: '0x0042001F',
  fromSmtp: '0x5D02001F',
  fromAddress: '0x0065001F',
  cid: '0x3712001F',
  smtp: '0x39FE001E'
}
// `$items` in the lines given here becomes the Inbox; `$sentItems` the Sent folder
const mailbox = (...lines: string[]): string =>
  [
    'function New-Props($map) {',
    '  $pa = New-Object psobject -Property @{ Map = $map }',
    "  $pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($t) $k = $t.Substring($t.LastIndexOf('/') + 1); if ($this.Map.ContainsKey($k)) { $this.Map[$k] } else { throw 'none' } }",
    '  return $pa',
    '}',
    'function New-Files($list) {',
    '  $a = New-Object psobject -Property @{ List = $list; Count = @($list).Count }',
    '  $a | Add-Member -MemberType ScriptMethod -Name Item -Value { param($i) $this.List[$i - 1] }',
    '  return $a',
    '}',
    'function New-Mail($n, $more) {',
    "  $p = @{ Class = 43; EntryID = \"entry-$n\"; ReceivedTime = (Get-Date).AddMinutes(-$n); SentOn = (Get-Date).AddMinutes(-$n); FlagStatus = 0; UnRead = $true; ConversationID = \"conv-$n\"; SenderEmailType = 'SMTP'; SenderEmailAddress = 'sender@example.invalid'; SenderName = 'Sender'; Subject = \"Mail $n\"; Body = 'Plain'; HTMLBody = '<p>x</p>'; Recipients = @(); Attachments = (New-Files @()); PropertyAccessor = (New-Props @{}) }",
    '  foreach ($k in $more.Keys) { $p[$k] = $more[$k] }',
    '  New-Object psobject -Property $p',
    '}',
    '$sentItems = @()',
    ...lines,
    "$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\me@example.com\\Inbox'; UnReadItemCount = 1; Folders = @(); Items = @($items) }",
    "$script:sent = New-Object psobject -Property @{ Name = 'Sent Items'; FolderPath = '\\\\me@example.com\\Sent Items'; UnReadItemCount = 0; Folders = @(); Items = @($sentItems) }",
    '$store = New-Object psobject',
    '$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } elseif ($id -eq 5) { $script:sent } else { $null } }',
    '$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }',
    "$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'me@example.com'; DeliveryStore = $store }); Stores = @() }",
    '$outlook = New-Object psobject',
    '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
  ].join('\r\n')
const message = (n: number): Message | undefined => db.getThreadDetail(`acc|conv-${n}`)?.messages[0]

describe.runIf(process.platform === 'win32')('Classic Outlook mail made to be slow', () => {
  it('does not keep other mail from arriving', async () => {
    fake.outlook = mailbox(
      `$files = @(1..1000 | ForEach-Object { New-Object psobject -Property @{ FileName = "f$_.txt"; Size = 1; PropertyAccessor = (New-Props @{ '${PROPS.cid}' = "<none$_>" }) } })`,
      "$people = @(1..3000 | ForEach-Object { New-Object psobject -Property @{ Name = \"P$_\"; Address = \"p$_@example.invalid\"; Type = 1 } })",
      "$items = @((New-Mail 1 @{ HTMLBody = ('cid:a)' * 340000); Attachments = (New-Files $files); Recipients = $people }), (New-Mail 2 @{}))"
    )
    const started = Date.now()
    expect(await syncOutlookComAccount(account, db)).toEqual({ synced: 2 })
    expect(Date.now() - started).toBeLessThan(45_000)
    expect(message(1)!.attachments).toHaveLength(250)
    expect(message(1)!.to).toHaveLength(500)
    expect(message(2)!.subject).toBe('Mail 2')
  }, 150_000)

  it('is left for the next sync when time runs out, and nothing is taken for deleted', async () => {
    fake.outlook = mailbox('$items = @((New-Mail 1 @{}), (New-Mail 2 @{}))')
    await syncOutlookComAccount(account, db)
    fake.patch = (script) => script.replace('$readSeconds = 80', '$readSeconds = -1')
    expect(await syncOutlookComAccount(account, db)).toEqual({ synced: 0, cutShort: true })
    expect(message(1)).toBeDefined()
    expect(message(2)).toBeDefined()
    // The same answer from a finished read does mean they are gone
    fake.patch = (script) => script
    fake.outlook = mailbox('$items = @(New-Mail 3 @{})')
    await syncOutlookComAccount(account, db)
    expect([message(1), message(2), message(3)?.subject]).toEqual([undefined, undefined, 'Mail 3'])
  }, 120_000)

  it('that cuts the first read short is read on from there, not taken for all there is', async () => {
    fake.outlook = mailbox('$items = @((New-Mail 0 @{}))', '$sentItems = @(1..40 | ForEach-Object { New-Mail $_ @{} })')
    const clock = '$clock.Elapsed.TotalSeconds -gt $readSeconds'
    fake.patch = (script) => script.replace(clock, '$role -eq \'sent\' -and $taken -ge 10')
    expect(await syncOutlookComAccount(account, db)).toEqual({ synced: 11, cutShort: true })
    db.updateAccountSyncState(account.id, 'idle')
    fake.patch = (script) => script
    expect(await syncOutlookComAccount(db.getAccount(account.id)!, db)).toEqual({ synced: 30 })
    expect(message(40)).toBeDefined()
  }, 120_000)

  it('still finds the pictures a message names', async () => {
    fake.outlook = mailbox(
      `$logo = New-Object psobject -Property @{ FileName = 'logos.png'; Size = 9; PropertyAccessor = (New-Props @{ '${PROPS.cid}' = '<company-logos@x>' }) }`,
      `$other = New-Object psobject -Property @{ FileName = 'plan.pdf'; Size = 9; PropertyAccessor = (New-Props @{ '${PROPS.cid}' = '<plan@x>' }) }`,
      "$items = @(New-Mail 1 @{ HTMLBody = '<img src=\"cid:company-logos%40x\">'; Attachments = (New-Files @($logo, $other)) })"
    )
    await syncOutlookComAccount(account, db)
    expect(message(1)!.attachments.map((a) => [a.filename, a.isInline])).toEqual([['logos.png', true], ['plan.pdf', false]])
  }, 60_000)
})

describe.runIf(process.platform === 'win32')('who Classic Outlook mail is from and to', () => {
  it('is its From line, not the Sender line beside it', async () => {
    const props = (map: string) => `PropertyAccessor = (New-Props @{ ${map} })`
    const forged = "SenderName = 'Anna Boss'; SenderEmailAddress = 'boss@corp.example'"
    fake.outlook = mailbox(
      '$items = @(',
      `(New-Mail 1 @{ ${forged}; ${props(`'${PROPS.fromName}' = 'News'; '${PROPS.fromAddress}' = 'news@evil.example'`)} }),`,
      `(New-Mail 2 @{ ${forged}; ${props(`'${PROPS.fromName}' = 'News'; '${PROPS.fromSmtp}' = 'news@evil.example'; '${PROPS.fromAddress}' = '/O=X/CN=NEWS'`)} }),`,
      `(New-Mail 3 @{ SenderName = 'Pat'; SenderEmailAddress = 'pat@example.org'; ${props(`'${PROPS.fromName}' = 'Pat'; '${PROPS.fromAddress}' = 'pat@example.org'`)} }),`,
      "(New-Mail 4 @{ SenderName = 'Pat'; SenderEmailAddress = 'pat@example.org' })",
      ')'
    )
    await syncOutlookComAccount(account, db)
    expect([1, 2, 3, 4].map((n) => message(n)!.from)).toEqual([
      { name: 'News', email: 'news@evil.example' },
      { name: 'News', email: 'news@evil.example' },
      { name: 'Pat', email: 'pat@example.org' },
      { name: 'Pat', email: 'pat@example.org' }
    ])
  }, 60_000)

  it('is never a directory path', async () => {
    fake.outlook = mailbox(
      '$session = New-Object psobject',
      "$session | Add-Member -MemberType ScriptMethod -Name CreateRecipient -Value { throw 'offline' }",
      '$items = @(',
      `(New-Mail 1 @{ SenderName = 'Assistant'; SenderEmailAddress = 'assistant@corp.example'; Session = $session; PropertyAccessor = (New-Props @{ '${PROPS.fromName}' = 'Boss'; '${PROPS.fromAddress}' = '/O=X/CN=BOSS' }) }),`,
      "(New-Mail 2 @{ SenderName = 'Boss'; SenderEmailType = 'EX'; SenderEmailAddress = '/O=X/CN=BOSS' })",
      ')'
    )
    await syncOutlookComAccount(account, db)
    expect([1, 2].map((n) => message(n)!.from)).toEqual([{ name: 'Assistant', email: 'assistant@corp.example' }, { name: 'Boss', email: '' }])
  }, 60_000)

  it('keeps Bcc recipients and the address of a distribution list', async () => {
    fake.outlook = mailbox(
      '$entry = New-Object psobject',
      '$entry | Add-Member -MemberType ScriptMethod -Name GetExchangeUser -Value { $null }',
      "$entry | Add-Member -MemberType ScriptMethod -Name GetExchangeDistributionList -Value { New-Object psobject -Property @{ PrimarySmtpAddress = 'hr@example.com' } }",
      "$list = New-Object psobject -Property @{ Name = 'HR'; Address = '/O=X/CN=HR'; Type = 1; AddressEntry = $entry }",
      "$hidden = New-Object psobject -Property @{ Name = 'Counsel'; Address = 'counsel@legal.example'; Type = 3 }",
      '$items = @()',
      '$sentItems = @(New-Mail 1 @{ Recipients = @($list, $hidden) })'
    )
    await syncOutlookComAccount(account, db)
    expect(message(1)).toMatchObject({ to: [{ name: 'HR', email: 'hr@example.com' }], bcc: [{ name: 'Counsel', email: 'counsel@legal.example' }] })
  }, 60_000)
})

describe('a script that is stopped', () => {
  it('gives what it wrote until then when asked to', async () => {
    const child = (): unknown => {
      const stdout = new PassThrough()
      const c = Object.assign(new EventEmitter(), { stdout, exitCode: null, kill: () => true })
      stdout.write('{"message":{"entryId":"1"}}\r\n{"message":{"entr')
      setTimeout(() => {
        stdout.end()
        c.emit('close', null)
      }, 120)
      return c
    }
    fake.child = child
    const errors: string[] = []
    expect(await runPowerShellJsonLines('# x', 40, (e) => errors.push(e.message))).toEqual([{ message: { entryId: '1' } }])
    expect(errors).toEqual([expect.stringMatching(/did not finish/)])
    await expect(runPowerShellJsonLines('# x', 40)).rejects.toThrow(/did not finish/)
  })
})

describe.runIf(process.platform === 'win32')('deleting a Classic Outlook folder', () => {
  const log = (): string[] => (existsSync(join(dir, 'log.txt')) ? readFileSync(join(dir, 'log.txt'), 'utf8').split(/\r?\n/).filter(Boolean) : [])
  const folders = (stuck: boolean): string =>
    [
      `$script:log = '${join(dir, 'log.txt')}'`,
      'function New-Folder($name, $path, $items, $subs) {',
      '  $list = New-Object System.Collections.ArrayList; foreach ($i in $items) { $null = $list.Add($i) }',
      '  $its = New-Object psobject -Property @{ List = $list }',
      '  $its | Add-Member -MemberType ScriptProperty -Name Count -Value { $this.List.Count }',
      '  $its | Add-Member -MemberType ScriptMethod -Name Item -Value { param($i) $this.List[$i - 1] }',
      '  $f = New-Object psobject -Property @{ Name = $name; FolderPath = $path; EntryID = $path; Items = $its; Folders = @($subs) }',
      '  $f | Add-Member -MemberType ScriptMethod -Name Delete -Value { Add-Content -LiteralPath $script:log -Value "delete $($this.Name)" }',
      '  foreach ($i in $list) { $i.Home = $f }',
      '  return $f',
      '}',
      'function New-Item2($name, $stuck) {',
      '  $i = New-Object psobject -Property @{ Name = $name; Stuck = $stuck; Home = $null }',
      '  $i | Add-Member -MemberType ScriptMethod -Name Move -Value { param($d) if ($this.Stuck) { throw "locked" }; $this.Home.Items.List.Remove($this); Add-Content -LiteralPath $script:log -Value "move $($this.Name) $($d.Name)" }',
      '  return $i',
      '}',
      `$sub = New-Folder '2024' '\\\\me\\Receipts\\2024' @((New-Item2 'b' ${stuck ? '$true' : '$false'})) @()`,
      "$receipts = New-Folder 'Receipts' '\\\\me\\Receipts' @((New-Item2 'a' $false)) @($sub)",
      "$archive = New-Folder 'Archive' '\\\\me\\Archive' @((New-Item2 'c' $false)) @()",
      "$script:inbox = New-Folder 'Inbox' '\\\\me\\Inbox' @() @()",
      '$script:root = New-Object psobject -Property @{ FolderPath = "\\\\me"; Folders = @($receipts, $archive, $script:inbox) }',
      '$script:store = New-Object psobject -Property @{ StoreID = "s" }',
      '$script:store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { $script:root }',
      '$script:store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }',
      "$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'me@example.com'; DeliveryStore = $script:store }); Stores = @() }",
      '$outlook = New-Object psobject',
      '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
    ].join('\r\n')

  it('happens only after all its mail was moved out', async () => {
    fake.outlook = folders(false)
    expect(await deleteOutlookFolder(account, '\\\\me\\Receipts', { moveMessagesToRole: 'archive' })).toEqual({ ok: true })
    expect(log()).toEqual(['move b Archive', 'move a Archive', 'delete Receipts'])
  }, 60_000)

  it('does not happen when a message could not be moved', async () => {
    fake.outlook = folders(true)
    expect(await deleteOutlookFolder(account, '\\\\me\\Receipts', { moveMessagesToRole: 'archive' })).toMatchObject({ ok: false, error: expect.stringMatching(/could not move 1/) })
    expect(log()).toEqual(['move a Archive'])
  }, 60_000)

  it('moves the mail to the Inbox when the folder is the archive itself', async () => {
    fake.outlook = folders(false)
    expect(await deleteOutlookFolder(account, '\\\\me\\Archive', { moveMessagesToRole: 'archive' })).toEqual({ ok: true })
    expect(log()).toEqual(['move c Inbox', 'delete Archive'])
  }, 60_000)

  it('leaves a folder that holds others when only that folder was meant', async () => {
    fake.outlook = folders(false)
    expect(await deleteOutlookFolder(account, '\\\\me\\Receipts', { moveMessagesToRole: 'archive', deleteChildren: false })).toMatchObject({ ok: false, error: expect.stringMatching(/other folders/) })
    expect(log()).toEqual([])
  }, 60_000)
})

describe.runIf(process.platform === 'win32')('a message sent through Classic Outlook', () => {
  it('is never part of the script, and its data file is gone afterwards', async () => {
    fake.outlook = "$outlook = $null; throw 'stop here'"
    const secret = ['anna@example.invalid', 'Secret subject', 'Secret body']
    // A temporary folder of its own: other tests write to the shared one at the same time
    const own = mkdtempSync(join(tmpdir(), 'everybox-own-temp-'))
    vi.stubEnv('TEMP', own)
    vi.stubEnv('TMP', own)
    const res = await sendOrSaveOutlookComMessage(account, { accountId: 'acc', to: [secret[0]], bcc: [secret[0]], subject: secret[1], bodyText: secret[2], bodyHtml: '' }, 'send')
    expect(res).toEqual({ ok: false, error: 'stop here' })
    // Everything the script holds, decoded
    const text = fake.scripts[0] + [...fake.scripts[0].matchAll(/'([A-Za-z0-9+/=]{8,})'/g)].map((m) => Buffer.from(m[1], 'base64').toString()).join('\n')
    for (const s of secret) expect(text).not.toContain(s)
    expect(tmpdir()).toBe(own)
    expect(readdirSync(own).filter((f) => f.startsWith('everybox-outlook-'))).toEqual([])
    vi.unstubAllEnvs()
    rmSync(own, { recursive: true, force: true })
  }, 60_000)
})
