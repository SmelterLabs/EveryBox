import { readFileSync, unlinkSync, writeFileSync } from 'fs'
import { describe, expect, it, vi } from 'vitest'
import type { Account, SendEmailPayload } from '../src/shared/types'

// Runs the real send script in Windows PowerShell, with Outlook replaced by a stand-in whose Send and Save
// throw a marker, so a test can see whether the script would have sent anything.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const fakeOutlook = [
    "Add-Type -TypeDefinition 'public class FakeMailItem { public string To; public string CC; public string BCC; public string Subject; public string HTMLBody; public object SendUsingAccount { get; set; } public void Send() { throw new System.Exception(\"fake-send-called\"); } public void Save() { throw new System.Exception(\"fake-save-called\"); } }'",
    '$script:fakeMail = New-Object FakeMailItem',
    '$outlook = New-Object psobject',
    '$outlook | Add-Member -MemberType ScriptMethod -Name CreateItem -Value { param($t) $script:fakeMail }',
    '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = $env:FAKE_OUTLOOK_ACCOUNT }) } }'
  ].join('\r\n')
  return {
    ...actual,
    execFile: (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: { stdout: string }) => void) => {
      const scriptPath = args[args.length - 1]
      const fakePath = `${scriptPath}.fake.ps1`
      writeFileSync(fakePath, readFileSync(scriptPath, 'utf8').replace('$outlook = Get-OutlookApp', fakeOutlook), 'utf8')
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

const { sendOrSaveOutlookComMessage } = await import('../src/main/mail/outlook-com-sync')

const account = { id: 'acc-1', provider: 'outlook-local', email: 'shared@example.com' } as Account
const payload = { accountId: 'acc-1', to: ['someone@example.invalid'], subject: 'Hi', bodyText: 'Hello' } as SendEmailPayload

describe.runIf(process.platform === 'win32')('Classic Outlook send identity', () => {
  it('fails and sends nothing when no Outlook account has the address', async () => {
    process.env.FAKE_OUTLOOK_ACCOUNT = 'personal@example.com'
    const result = await sendOrSaveOutlookComMessage(account, payload, 'send')
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/No Outlook account sends as this address/)
  }, 30_000)

  it('does not save a draft under another account either', async () => {
    process.env.FAKE_OUTLOOK_ACCOUNT = 'personal@example.com'
    const result = await sendOrSaveOutlookComMessage(account, payload, 'draft')
    expect(result.error).toMatch(/No Outlook account sends as this address/)
  }, 30_000)

  it('sends from the Outlook account whose address matches, ignoring case', async () => {
    process.env.FAKE_OUTLOOK_ACCOUNT = 'Shared@Example.com'
    const result = await sendOrSaveOutlookComMessage(account, payload, 'send')
    expect(result.error).toMatch(/fake-send-called/)
  }, 30_000)
})
