import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/shared/types'

// The real sync script runs in Windows PowerShell, with stand-in objects in place of Outlook
const fake = vi.hoisted(() => ({ outlook: '' }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: object) => {
      const scriptPath = args[args.length - 1]
      const text = readFileSync(scriptPath, 'utf8')
      if (!text.includes('$outlook = Get-OutlookApp')) throw new Error('script no longer opens Outlook where expected')
      writeFileSync(scriptPath, text.replace('$outlook = Get-OutlookApp', fake.outlook), 'utf8')
      return actual.spawn(cmd, args, opts as never)
    }
  }
})

const { GlassmailDB } = await import('../src/main/db/database')
const { syncOutlookComAccount } = await import('../src/main/mail/outlook-com-sync')

const PASS = 'Authentication-Results: spf=pass smtp.mailfrom=shop.example; dmarc=pass header.from=shop.example\r\n'
// Ordinary mail, from which the receiving server is learned
const ORDINARY = 'Authentication-Results: spf=pass smtp.mailfrom=other.example; dkim=none;dmarc=bestguesspass action=none header.from=other.example\r\n'

const account = { id: 'acc-1', provider: 'outlook-local', name: 'Me', email: 'me@example.com', color: '#000000', signatureHtml: '', isEnabled: true, calendarEnabled: true, syncStatus: 'idle' } as Account
let dir: string
let db: InstanceType<typeof GlassmailDB>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-outlook-sender-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})
const verdicts = (...ns: number[]) => ns.map((n) => db.getThreadDetail(`acc-1|conv-${n}`)!.messages[0].senderVerified)

describe.runIf(process.platform === 'win32')('the sender of Classic Outlook mail', () => {
  // The Inbox of the stand-in: the transport headers of each message, and the kind of its sender's address
  const setInbox = (headers: string[], types: (string | undefined)[] = []): void => {
    fake.outlook = [
      'function New-Mail($n, $b64, $type) {',
      '  $m = New-Object psobject -Property @{ Class = 43; EntryID = "entry-$n"; ReceivedTime = (Get-Date).AddDays(-($n % 9)).AddMinutes(-$n); FlagStatus = 0; UnRead = $true; ConversationID = "conv-$n"; SenderEmailType = $type; SenderEmailAddress = \'news@shop.example\'; SenderName = \'Shop\'; Subject = "Mail $n"; Body = \'Plain body\'; HTMLBody = \'<p>x</p>\'; Recipients = @(); Attachments = (New-Object psobject -Property @{ Count = 0 }) }',
      '  $pa = New-Object psobject -Property @{ Headers = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) }',
      "  $pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($tag) if ($tag -like '*0x007D001F' -and $this.Headers) { $this.Headers } else { throw 'none' } }",
      '  $m | Add-Member -NotePropertyName PropertyAccessor -NotePropertyValue $pa -PassThru',
      '}',
      "$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\me@example.com\\Inbox'; UnReadItemCount = 5; Folders = @(); Items = @(",
      headers.map((h, i) => `  (New-Mail ${i + 1} '${Buffer.from(h).toString('base64')}' '${types[i] ?? 'SMTP'}')`).join(',\r\n'),
      ') }',
      '$store = New-Object psobject',
      '$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }',
      '$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }',
      "$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'me@example.com'; DeliveryStore = $store }); Stores = @() }",
      '$outlook = New-Object psobject',
      '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
    ].join('\r\n')
  }

  it('counts as verified only when the receiving server says so', async () => {
    const headers = [
      // As Exchange Online writes it: no server name first, and folded over several lines
      'Received: from a by b\r\nAuthentication-Results: spf=pass (sender IP is 192.0.2.1)\r\n smtp.mailfrom=shop.example; dkim=pass (signature was verified)\r\n\theader.d=shop.example;dmarc=pass action=none\r\n header.from=shop.example;compauth=pass reason=100\r\nFrom: news@shop.example\r\n',
      'Authentication-Results: spf=fail smtp.mailfrom=else.example; dkim=none;dmarc=fail action=none header.from=shop.example\r\nAuthentication-Results: mx; dmarc=pass header.from=shop.example\r\n',
      'Subject: hi\r\nX-Note: Authentication-Results: mx; dmarc=pass header.from=shop.example\r\nARC-Authentication-Results: i=1; mx; dmarc=pass header.from=shop.example\r\n',
      '',
      `X-Pad: ${'a'.repeat(30_000)}\r\nAuthentication-Results: spf=pass smtp.mailfrom=shop.example; dmarc=pass header.from=shop.example\r\n`,
      // Written by the sender, in the name of another server
      'Authentication-Results: mx.evil.example; dmarc=pass header.from=shop.example\r\n',
      // Ordinary mail, from which the receiving server is learned
      ...Array.from({ length: 14 }, () => 'Authentication-Results: spf=pass smtp.mailfrom=other.example; dkim=none;dmarc=bestguesspass action=none header.from=other.example\r\n')
    ]
    const outside = headers.length
    // Colleagues' mail: without headers, with headers that say nothing on the sender, and with a sender found to be forged
    headers.push('', 'Received: from a by b\r\n', 'Received: from a by b\r\nAuthentication-Results: dkim=none (message not signed)\r\n header.d=none;dmarc=none action=none header.from=shop.example;\r\n', 'Authentication-Results: dkim=none;dmarc=fail action=none header.from=shop.example\r\n')
    // So many that they would hide the server that checks the rest
    headers.push(...Array.from({ length: 25 }, () => 'Received: from a by b\r\n'))
    setInbox(headers, headers.map((_, i) => (i < outside ? 'SMTP' : 'EX')))
    expect(await syncOutlookComAccount(account, db)).toEqual({ synced: headers.length })
    expect(verdicts(1, 2, 3, 4, 5, 6)).toEqual([true, false, false, false, true, false])
    expect(verdicts(21, 22, 23, 24)).toEqual([true, undefined, undefined, false])
  }, 60_000)

  it('is judged once a server is learned, for mail that is already stored too', async () => {
    setInbox([PASS, ...Array.from({ length: 4 }, () => ORDINARY)])
    await syncOutlookComAccount(account, db)
    expect(verdicts(1, 2)).toEqual([undefined, undefined])
    // As an older version stored it, believing any server
    db.db.exec('UPDATE messages SET sender_verified = 1')
    expect(verdicts(1)).toEqual([undefined])
    db.updateAccountSyncState(account.id, 'idle')
    setInbox([PASS, ...Array.from({ length: 11 }, () => ORDINARY)])
    await syncOutlookComAccount(db.getAccount(account.id)!, db)
    await syncOutlookComAccount(db.getAccount(account.id)!, db)
    expect(verdicts(1, 2)).toEqual([true, false])
  }, 90_000)
})
