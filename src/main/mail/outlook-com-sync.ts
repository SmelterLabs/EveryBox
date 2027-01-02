import { execFile, spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { accessSync, constants, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createInterface } from 'readline'
import { POWERSHELL_EXE, TASKKILL_EXE } from '../security/guards'
import type { GlassmailDB } from '../db/database'
import type {
  Account,
  CalendarInvite,
  EmailAddress,
  Folder,
  Message,
  OutlookStoreInfo,
  SendEmailPayload
} from '../../shared/types'
import {
  cleanExtractedUrl,
  extractMeetingUrl,
  normalizeAttendeeStatus,
  normalizeEventDescription
} from '../calendar/calendar-utils'
import {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseListUnsubscribe,
  stripTrackingPixels
} from './classifier'
import { MaybeSentError, prepareOutgoingBodies } from './rfc822-builder'
import { trackOperation } from '../diagnostics/stall-logger'
import { judgeSender, learnAuthServerOverTime } from '../../../packages/shared/src/sender-verification'

// Classic Outlook exposes a single-threaded STA COM server; serialize all PowerShell COM
// invocations per process so concurrent polls, calendar imports, sends, and mutations never contend.
let outlookComQueue: Promise<unknown> = Promise.resolve()

export function enqueueOutlookCom<T>(task: () => Promise<T>): Promise<T> {
  const run = outlookComQueue.then(task, task)
  outlookComQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function killProcessTree(child: { pid?: number; kill?: () => boolean } | undefined): void {
  if (!child) return
  if (process.platform === 'win32' && child.pid) {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to taskkill.exe, not user input
    execFile(TASKKILL_EXE, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => undefined)
  } else if (typeof child.kill === 'function') {
    try {
      child.kill()
    } catch {
      // Ignore kill failure on already-exited process
    }
  }
}

function execPowerShell(
  args: string[],
  timeoutMs: number,
  maxBuffer: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof execFile> | undefined
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killProcessTree(child)
      reject(new Error(`Classic Outlook did not finish within ${Math.round(timeoutMs / 1000)} seconds.`))
    }, timeoutMs)

    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to Windows PowerShell, not user input
    child = execFile(POWERSHELL_EXE, args, { windowsHide: true, maxBuffer }, (err, stdout, stderr) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (err) {
        const stderrStr = typeof stderr === 'string' ? stderr.trim() : ''
        reject(new Error(stderrStr ? `${err.message} (${stderrStr.slice(0, 500)})` : err.message))
        return
      }
      const outStr = typeof stdout === 'string' ? stdout : (stdout as unknown as { stdout?: string })?.stdout ?? ''
      const errStr = typeof stderr === 'string' ? stderr : (stdout as unknown as { stderr?: string })?.stderr ?? ''
      resolve({ stdout: outStr, stderr: errStr })
    })
  })
}

// `data` reaches the script as the lines of $data, through a file that lives as long as the script does. Windows can
// keep the text of a script in a log that other people on the computer read, so no message is ever part of it.
async function runPowerShellJson<T>(script: string, timeoutMs = 90_000, data?: string[]): Promise<T> {
  return enqueueOutlookCom(async () => {
    // Write to a temporary .ps1 file (UTF-8 with BOM) so large scripts never hit
    // Windows' 32 KB command-line limit (ENAMETOOLONG) on -EncodedCommand.
    const scriptPath = join(tmpdir(), `everybox-outlook-${randomUUID()}.ps1`)
    const dataPath = `${scriptPath}.txt`
    const readData = data
      ? `$data = @([System.IO.File]::ReadAllLines([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toB64(dataPath)}'))))\r\n`
      : ''
    try {
      if (data) writeFileSync(dataPath, data.map(toB64).join('\r\n'), 'utf8')
      writeFileSync(scriptPath, `\uFEFF${readData}${script}`, 'utf8')
      const { stdout } = await execPowerShell(
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        timeoutMs,
        64 * 1024 * 1024
      )
      const trimmed = stdout.trim()
      if (!trimmed) {
        throw new Error('Classic Outlook returned no data.')
      }
      return JSON.parse(trimmed) as T
    } finally {
      for (const path of data ? [scriptPath, dataPath] : [scriptPath]) {
        try {
          unlinkSync(path)
        } catch {
          // Ignore temp cleanup failure
        }
      }
    }
  })
}

/**
 * Runs a script that writes one compressed JSON document per line (`Write-JsonLine`) and returns the
 * documents. Lines are parsed as they arrive, so no whole-output buffer limit exists for a large
 * mailbox or calendar to overflow; one item's size is bounded by the script (`PS_JSON_LINE_HELPERS`).
 * With `onTimeout`, a script that runs out of time gives the documents it wrote until then.
 */
export async function runPowerShellJsonLines(script: string, timeoutMs: number, onTimeout?: (error: Error) => void): Promise<unknown[]> {
  return enqueueOutlookCom(async () => {
    const scriptPath = join(tmpdir(), `everybox-outlook-${randomUUID()}.ps1`)
    writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8')
    const child = spawn(
      // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to Windows PowerShell, not user input
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let stderrText = ''
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string | Buffer) => {
        if (stderrText.length < 8192) {
          stderrText += String(chunk).slice(0, 8192 - stderrText.length)
        }
      })
    }
    let startError: Error | undefined
    const exited = new Promise<number | null>((resolve) => {
      child.once('error', (err) => {
        startError = err
        resolve(null)
      })
      child.once('close', resolve)
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)
    const records: unknown[] = []
    try {
      for await (const raw of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
        // trim() also drops a byte-order mark; anything that is not a JSON document is stray host output
        const line = raw.trim()
        if (!line.startsWith('{') && !line.startsWith('[')) continue
        try {
          records.push(JSON.parse(line))
        } catch (err) {
          // The last line of a script that was stopped can be cut off
          if (!timedOut) throw err
        }
      }
      const code = await exited
      if (startError) throw startError
      if (timedOut) {
        const error = new Error(`Classic Outlook did not finish within ${Math.round(timeoutMs / 1000)} seconds.`)
        if (!onTimeout) throw error
        onTimeout(error)
        return records
      }
      if (code !== 0) {
        const detail = stderrText.trim()
        throw new Error(
          detail
            ? `Classic Outlook script exited with code ${code}: ${detail.slice(0, 1000)}`
            : `Classic Outlook script exited with code ${code}.`
        )
      }
      return records
    } finally {
      clearTimeout(timer)
      if (child.exitCode === null) killProcessTree(child)
      try {
        unlinkSync(scriptPath)
      } catch {
        // Ignore temp cleanup failure
      }
    }
  })
}

/**
 * PowerShell helpers for scripts read by `runPowerShellJsonLines`. Windows PowerShell 5.1's
 * ConvertTo-Json writes ' < > & and control characters as six-byte \u00XX escapes, so a field's size is
 * measured on its JSON form in UTF-8, never on its character count.
 */
export const PS_JSON_LINE_HELPERS = `
function Limit-JsonBytes($text, $maxBytes) {
  $s = [string]$text
  # Six bytes per UTF-16 unit is the most any character takes once escaped
  if ($s.Length * 6 + 2 -le $maxBytes) { return $s }
  $size = [Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json -InputObject $s -Compress))
  while ($size -gt $maxBytes) {
    $s = $s.Substring(0, [int][Math]::Floor($s.Length * ($maxBytes / $size) * 0.98))
    $size = [Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json -InputObject $s -Compress))
  }
  return $s
}

function Write-JsonLine($obj) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $obj -Depth 6 -Compress))
}
`

function toB64(str: string): string {
  return Buffer.from(str || '', 'utf8').toString('base64')
}

export function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function normalizeOutlookContentId(raw: string): string {
  let s = (raw || '').trim()
  try {
    s = decodeURIComponent(s)
  } catch {
    // keep raw if malformed percent-encoding
  }
  return s.trim().replace(/^<+|>+$/g, '').trim()
}

async function runPowerShellEncodedJson<T>(script: string, timeoutMs = 45_000): Promise<T> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // Fall back to temp .ps1 if encoded command approaches Windows' 32 KB command-line ceiling
  // (delegate before entering the queue to avoid self-deadlock).
  if (encoded.length > 24_000) {
    return runPowerShellJson<T>(script, timeoutMs)
  }
  return enqueueOutlookCom(async () => {
    const { stdout } = await execPowerShell(
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      timeoutMs,
      16 * 1024 * 1024
    )
    const trimmed = stdout.trim()
    if (!trimmed) {
      throw new Error('Classic Outlook returned no data.')
    }
    return JSON.parse(trimmed) as T
  })
}

const PS_COMMON_HELPERS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
${PS_JSON_LINE_HELPERS}

function Get-OutlookApp {
  try {
    return [Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
  } catch {
    return New-Object -ComObject Outlook.Application
  }
}

function From-B64($b64) {
  if ([string]::IsNullOrEmpty($b64)) { return '' }
  return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
}

function Normalize-ContentId($raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  $s = ([string]$raw).Trim()
  try { $s = [System.Uri]::UnescapeDataString($s) } catch {}
  return $s.Trim().Trim('<', '>').Trim().ToLowerInvariant()
}

# The Content-IDs a message's HTML names. Read once per message and only so many of them: a sender can repeat
# them hundreds of thousands of times and add an attachment for each.
function Get-InlineCids($bodyHtml) {
  $cids = New-Object 'System.Collections.Generic.HashSet[string]'
  if ($bodyHtml) {
    $m = [regex]::Match($bodyHtml, 'cid:<?([^"''\\s)<>]+)>?', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    for ($n = 0; $m.Success -and $n -lt 2000; $n++) {
      $null = $cids.Add((Normalize-ContentId $m.Groups[1].Value))
      $m = $m.NextMatch()
    }
  }
  return , $cids
}

function Find-TargetStore($ns, $targetEmail, $targetStoreName) {
  $emailLow = $targetEmail.ToLower()
  $nameLow = $targetStoreName.ToLower()
  try {
    foreach ($acc in $ns.Accounts) {
      $smtp = ''
      try { $smtp = ([string]$acc.SmtpAddress).ToLower() } catch {}
      if ($smtp -and $smtp -eq $emailLow -and $null -ne $acc.DeliveryStore) {
        return $acc.DeliveryStore
      }
    }
  } catch {}
  foreach ($st in $ns.Stores) {
    $dn = ''
    try { $dn = ([string]$st.DisplayName).ToLower() } catch {}
    if ($dn -eq $emailLow -or ($nameLow -and $dn -eq $nameLow)) {
      return $st
    }
  }
  return $null
}

function Get-MapiText($item, $tag) {
  try { return [string]$item.PropertyAccessor.GetProperty("http://schemas.microsoft.com/mapi/proptag/$tag") } catch { return '' }
}

# The email address of an address book entry: a person, or a distribution list
function Resolve-AddressEntry($entry) {
  try {
    $ex = $entry.GetExchangeUser()
    if ($null -ne $ex -and $ex.PrimarySmtpAddress) { return [string]$ex.PrimarySmtpAddress }
  } catch {}
  try {
    $dl = $entry.GetExchangeDistributionList()
    if ($null -ne $dl -and $dl.PrimarySmtpAddress) { return [string]$dl.PrimarySmtpAddress }
  } catch {}
  return (Get-MapiText $entry '0x39FE001E')
}

# Who a message is from: its From line, which mail servers check, and not the Sender line beside it, which a sender
# can fill in with any name and address. Outlook keeps From as the "sent representing" properties and gives Sender
# as SenderName and SenderEmailAddress; for most mail both are the same.
function Resolve-From($item) {
  $name = Get-MapiText $item '0x0042001F'
  $email = Get-MapiText $item '0x5D02001F'
  if (-not $email) {
    $raw = Get-MapiText $item '0x0065001F'
    $sender = ''
    try { $sender = [string]$item.SenderEmailAddress } catch {}
    if ($raw -and -not $raw.StartsWith('/')) {
      $email = $raw
    } elseif ($raw -and $raw -ne $sender) {
      # Sent for someone else inside the organisation
      try {
        $rcpt = $item.Session.CreateRecipient($raw)
        if ($rcpt.Resolve()) { $email = Resolve-AddressEntry $rcpt.AddressEntry }
      } catch {}
    }
  }
  if (-not $email) {
    $email = Resolve-SenderEmail $item
    try { $name = [string]$item.SenderName } catch {}
  }
  return @{ name = $name; email = $email }
}

function Resolve-SenderEmail($item) {
  try {
    $t = [string]$item.SenderEmailType
    if ($t -eq 'EX') {
      try {
        $ex = $item.Sender.GetExchangeUser()
        if ($null -ne $ex -and $ex.PrimarySmtpAddress) { return [string]$ex.PrimarySmtpAddress }
      } catch {}
      try {
        $smtp = [string]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x5D01001F')
        if ($smtp) { return $smtp }
      } catch {}
      # What is left is a directory path, which is no address
      return ''
    }
    return [string]$item.SenderEmailAddress
  } catch {
    return ''
  }
}

function Resolve-Recipients($item) {
  $toList = New-Object System.Collections.ArrayList
  $ccList = New-Object System.Collections.ArrayList
  $bccList = New-Object System.Collections.ArrayList
  try {
    $n = 0
    foreach ($rec in $item.Recipients) {
      # Each one takes several calls into Outlook, and a sender can list thousands
      if ($n -ge 500) { break }
      $n++
      $addr = ''
      try { $addr = [string]$rec.Address } catch {}
      if (-not $addr.Contains('@') -or $addr.StartsWith('/')) {
        $addr = Get-MapiText $rec '0x39FE001E'
        if (-not $addr) { $addr = Resolve-AddressEntry $rec.AddressEntry }
      }
      $obj = [PSCustomObject]@{ name = (Limit-JsonBytes $rec.Name 2048); email = (Limit-JsonBytes $addr 1024) }
      if ($rec.Type -eq 1) { $null = $toList.Add($obj) }
      elseif ($rec.Type -eq 2) { $null = $ccList.Add($obj) }
      elseif ($rec.Type -eq 3) { $null = $bccList.Add($obj) }
    }
  } catch {}
  return @{ to = @($toList); cc = @($ccList); bcc = @($bccList) }
}
`

export type OutlookFailureKind =
  | 'not-installed'
  | 'not-started'
  | 'no-profile'
  | 'access-refused'
  | 'timeout'
  | 'not-windows'
  | 'other'

/**
 * Translates raw Windows COM / MAPI / PowerShell errors into plain-English messages.
 * Never returns raw HRESULTs, CLSIDs, or exception text to the page; callers log raw text separately.
 */
export function describeOutlookComError(raw: unknown): { kind: OutlookFailureKind; message: string } {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw || '')

  if (
    /80040154|REGDB_E_CLASSNOTREG|class not registered|800401F3|CO_E_CLASSSTRING|invalid class string|cannot load com type.*outlook|cannot find type.*outlook|80070002|0006F03A/i.test(
      text
    )
  ) {
    return {
      kind: 'not-installed',
      message:
        'Classic Outlook is not installed on this computer. The new Outlook app from Microsoft cannot be read this way; sign in with Microsoft instead.'
    }
  }

  if (
    /80070005|E_ACCESSDENIED|access is denied|access denied|programmatic access|permission denied|not authorized|80040119|elevation|administrator/i.test(
      text
    )
  ) {
    return {
      kind: 'access-refused',
      message:
        'Windows or Outlook blocked EveryBox from reading Classic Outlook. Open Classic Outlook normally (not as administrator) and allow access if Outlook asks, or sign in with Microsoft instead.'
    }
  }

  if (
    /no profile|80040111|MAPI_E_LOGON_FAILED|8004011C|MAPI_E_UNCONFIGURED|80040605|MAPI_E_NOT_INITIALIZED|no default mail client|choose profile|profile has not been configured/i.test(
      text
    )
  ) {
    return {
      kind: 'no-profile',
      message:
        'Classic Outlook does not have a mail profile set up yet. Open Classic Outlook and finish setting up your email there first, or sign in with Microsoft instead.'
    }
  }

  if (/did not finish within|timed? ?out|timeout/i.test(text)) {
    return {
      kind: 'timeout',
      message:
        'Classic Outlook did not answer in time. Open Classic Outlook, close any pop-up windows inside it, and try again — or sign in with Microsoft instead.'
    }
  }

  if (
    /800401E3|MK_E_UNAVAILABLE|80080005|CO_E_SERVER_EXEC_FAILURE|80010001|RPC_E_CALL_REJECTED|8001010A|RPC_E_SERVERCALL_RETRYLATER|800706BA|RPC_S_SERVER_UNAVAILABLE|rpc server is unavailable|returned no data/i.test(
      text
    )
  ) {
    return {
      kind: 'not-started',
      message:
        'Classic Outlook is not open or is still starting. Open Classic Outlook on this computer, wait for your mail to appear, and try again — or sign in with Microsoft instead.'
    }
  }

  return {
    kind: 'other',
    message:
      'Could not connect to Classic Outlook on this computer. Make sure Classic Outlook is installed and open, or sign in with Microsoft instead.'
  }
}

export async function listOutlookStores(): Promise<{
  available: boolean
  stores: OutlookStoreInfo[]
  error?: string
  errorKind?: OutlookFailureKind
}> {
  if (process.platform !== 'win32') {
    return {
      available: false,
      stores: [],
      errorKind: 'not-windows',
      error: 'Classic Outlook is only available on Windows. Sign in with Microsoft instead.'
    }
  }

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $accByStore = @{}
  foreach ($acc in $ns.Accounts) {
    try {
      if ($null -ne $acc.DeliveryStore -and $acc.SmtpAddress) {
        $accByStore[[string]$acc.DeliveryStore.StoreID] = @{
          email = [string]$acc.SmtpAddress
          type  = [int]$acc.AccountType
        }
      }
    } catch {}
  }

  $results = New-Object System.Collections.ArrayList
  foreach ($st in $ns.Stores) {
    try {
      $sid = [string]$st.StoreID
      $dn = [string]$st.DisplayName
      $info = $accByStore[$sid]
      $email = if ($info) { $info.email } elseif ($dn -match '@') { $dn } else { '' }
      if (-not $email) { continue }

      $storeType = 'Outlook'
      if ($info) {
        if ($info.type -eq 0) { $storeType = 'Exchange / M365' }
        elseif ($info.type -eq 1) { $storeType = 'IMAP' }
        elseif ($info.type -eq 2) { $storeType = 'POP3' }
        elseif ($info.type -eq 4) { $storeType = 'Exchange / M365' }
      } elseif ($st.ExchangeStoreType -in @(0, 1, 2, 3)) {
        $storeType = 'Exchange / M365'
      }

      $inboxCount = 0
      $unreadCount = 0
      try {
        $inbox = $st.GetDefaultFolder(6)
        $inboxCount = [int]$inbox.Items.Count
        $unreadCount = [int]$inbox.UnReadItemCount
      } catch {}

      $calPath = ''
      try {
        $cal = $st.GetDefaultFolder(9)
        if ($null -ne $cal) { $calPath = [string]$cal.FolderPath }
      } catch {}

      $null = $results.Add([PSCustomObject]@{
        storeId      = $sid
        displayName  = $dn
        email        = $email
        storeType    = $storeType
        inboxCount   = $inboxCount
        unreadCount  = $unreadCount
        calendarPath = $calPath
      })
    } catch {}
  }
  ConvertTo-Json -InputObject @($results) -Depth 4 -Compress
} catch {
  Write-Output (ConvertTo-Json -InputObject @{ error = $_.Exception.Message } -Compress)
}
`

  try {
    const raw = await runPowerShellJson<OutlookStoreInfo[] | { error: string }>(script, 30_000)
    if (!Array.isArray(raw)) {
      console.warn('[EveryBox Outlook COM] listOutlookStores error:', raw.error)
      const translated = describeOutlookComError(raw.error)
      return {
        available: false,
        stores: [],
        errorKind: translated.kind,
        error: translated.message
      }
    }
    return { available: true, stores: raw }
  } catch (err) {
    console.warn('[EveryBox Outlook COM] listOutlookStores failed:', err)
    const translated = describeOutlookComError(err)
    return {
      available: false,
      stores: [],
      errorKind: translated.kind,
      error: translated.message
    }
  }
}

interface RawComFolder {
  name: string
  path: string
  role: Folder['role']
  totalCount: number
  unreadCount: number
}

interface RawComMeetingInvite {
  uid?: string
  summary?: string
  location?: string
  description?: string
  startIso?: string
  endIso?: string
  allDay?: boolean
  organizerName?: string
  organizerEmail?: string
  onlineMeetingUrl?: string
  method?: string
  /** OlResponseStatus of this user's own answer (2 tentative, 3 accepted, 4 declined) */
  responseStatus?: number
  attendees?: { name?: string; email?: string; type?: number; status?: number }[]
}

interface RawComMessage {
  entryId: string
  conversationId?: string
  internetMessageId?: string
  folderRole: Folder['role']
  folderName?: string
  fromName?: string
  fromEmail?: string
  to?: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  subject?: string
  bodyText?: string
  bodyHtml?: string
  dateIso: string
  isRead: boolean
  isStarred: boolean
  isSent: boolean
  isDraft: boolean
  hasAttachments?: boolean
  attachments?: { filename: string; size: number; index: number; contentId?: string; isInline?: boolean }[]
  meetingInvite?: RawComMeetingInvite | null
  listUnsubscribe?: string
  isOther: boolean
  cached?: boolean
  /** The Received (name only) and Authentication-Results lines at the top of the headers; absent when not read */
  checkHeaders?: string
  /** False when Outlook has no transport headers for the message */
  hasHeaders?: boolean
  /** SenderEmailType: EX for a sender inside the Exchange organization */
  senderType?: string
}

const lastFolderWalkByAccount = new Map<string, number>()
// Stored mail whose headers were read in this run of the app, with the server it was to be judged by
const senderChecksRead = new Set<string>()

export async function syncOutlookComAccount(
  account: Account,
  db: GlassmailDB,
  singleFolder?: Folder
): Promise<{ synced: number; /** Time ran out before everything was read; the next sync reads on */ cutShort?: boolean }> {
  if (process.platform !== 'win32') return { synced: 0 }

  const [knownRemoteIds, missingAttRemoteIds] = trackOperation('sync:outlook-stored-ids', () => [
    db.getKnownRemoteIds(account.id),
    db.getRemoteIdsMissingAttachments(account.id)
  ])
  for (const rid of missingAttRemoteIds) {
    knownRemoteIds.delete(rid)
  }
  // The first read of an account goes further back; one that ran out of time is taken up again, not counted as done
  const firstReadKey = `outlook_first_read:${account.id}`
  const isIncremental =
    !singleFolder && Boolean(account.lastSyncAt) && knownRemoteIds.size > 0 && db.getRawKv(firstReadKey) !== 'cut short'
  const lastWalk = lastFolderWalkByAccount.get(account.id) || 0
  const shouldWalkCustomFolders = !singleFolder && (!isIncremental || Date.now() - lastWalk > 10 * 60_000)

  const inboxLimit = isIncremental ? 60 : 80
  const sentLimit = isIncremental ? 25 : 160
  const otherLimit = isIncremental ? 15 : 30

  // Stored mail is not read again, except its headers, once, where nothing says yet whether a server vouched for
  // the sender: to learn that server, and to judge the message when it is known
  const authSampleKey = `outlook_auth_servers:${account.id}`
  const knownAuthServer = learnAuthServerOverTime(db.getRawKv(authSampleKey), []).server
  const readKey = (remoteId: string, server: string | undefined): string => JSON.stringify([account.id, server ?? null, remoteId])
  const unjudged = new Map(
    singleFolder
      ? []
      : trackOperation('sync:outlook-unjudged', () => db.listMailWithoutSenderVerdict(account.id, 5000))
          .filter((m) => !senderChecksRead.has(readKey(m.remoteId, knownAuthServer)))
          .map((m) => [m.remoteId, m])
  )

  const knownFile = join(tmpdir(), `everybox-known-${randomUUID()}.txt`)
  writeFileSync(knownFile, Array.from(knownRemoteIds, (id) => (unjudged.has(id) ? `?${id}` : id)).join('\n'), 'utf8')

  const targetEmailB64 = toB64(account.email)
  const targetStoreB64 = toB64(account.imapHost || account.email)
  const singleFolderPathB64 = toB64(singleFolder?.path || '')
  const knownFileB64 = toB64(knownFile)

  const script = `
${PS_COMMON_HELPERS}
$targetEmail = From-B64 '${targetEmailB64}'
$targetStore = From-B64 '${targetStoreB64}'
$singlePath  = From-B64 '${singleFolderPathB64}'
$knownPath   = From-B64 '${knownFileB64}'
$walkCustom  = ${shouldWalkCustomFolders ? '$true' : '$false'}
$skipOther   = ${account.outlookFocusedMode === 'focused-only' ? '$true' : '$false'}

# Marked with a question mark: stored, but the headers that say who sent it are still wanted
$knownSet = @{}
$unjudgedSet = @{}
if ($knownPath -and (Test-Path -LiteralPath $knownPath)) {
  foreach ($line in [System.IO.File]::ReadLines($knownPath)) {
    if ($line.StartsWith('?')) { $line = $line.Substring(1); $unjudgedSet[$line] = $true }
    if ($line) { $knownSet[$line] = $true }
  }
}

# What the receiving server says about the sender. It adds its lines on top of what it was sent, and the first
# Received line shows where they end, so the top is passed on as it stands and judged by the caller.
function Read-SenderCheck($item) {
  $check = @{ headers = ''; hasHeaders = $false; type = ''; listUnsubscribe = '' }
  try { $check.type = [string]$item.SenderEmailType } catch {}
  try {
    $all = [string]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x007D001F')
    $check.hasHeaders = [bool]$all.Trim()
    $lines = New-Object System.Collections.ArrayList
    $m = [regex]::Match($all, '(?im)^(Received|Authentication-Results):((?:[^\\r\\n]+|\\r?\\n[ \\t])*)')
    for ($n = 0; $m.Success -and $n -lt 24; $n++) {
      if ($m.Groups[1].Value -eq 'Received') { $null = $lines.Add('Received: x') }
      else {
        # A longer one than any server writes is cut where the caller still sees that it is too long to read
        $value = $m.Groups[2].Value -replace '\\s+', ' '
        $null = $lines.Add('Authentication-Results:' + $value.Substring(0, [Math]::Min($value.Length, 8200)))
      }
      $m = $m.NextMatch()
    }
    $check.headers = $lines -join "\`n"
    $unsubMatch = [regex]::Match($all, '(?im)^List-Unsubscribe:((?:[^\\r\\n]+|\\r?\\n[ \\t])*)')
    if ($unsubMatch.Success) {
      $unsubVal = ($unsubMatch.Groups[1].Value -replace '\\r?\\n[ \\t]+', ' ').Trim()
      $check.listUnsubscribe = Limit-JsonBytes $unsubVal 4096
    }
  } catch {}
  return $check
}

# Reading stops here, well before the script is stopped; what is left is read by the next sync
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$readSeconds = 80
$script:cutShort = $false

function Read-FolderMessages($folder, $role, $folderLabel, $limit) {
  try {
    $items = $folder.Items
    if ($role -eq 'sent') {
      try { $items.Sort('[SentOn]', $true) } catch { try { $items.Sort('[ReceivedTime]', $true) } catch {} }
    } else {
      try { $items.Sort('[ReceivedTime]', $true) } catch {}
    }

    $taken = 0
    $hiddenOther = 0
    foreach ($item in $items) {
      # Hidden "Other" mail is looked past (up to 1000 of it) so it cannot crowd Focused mail out of the window
      if ($taken -ge $limit -or $hiddenOther -ge 1000) { break }
      if ($clock.Elapsed.TotalSeconds -gt $readSeconds) { $script:cutShort = $true; break }
      try {
        # 43 = olMail; 53 = olMeetingRequest; 54 = olMeetingCancellation; 55-57 = olMeetingResponse*
        $cls = [int]$item.Class
        $isMeetingItem = ($cls -in @(53, 54, 55, 56, 57))
        if ($cls -ne 43 -and -not $isMeetingItem) { continue }
        $taken++
        $entryId = [string]$item.EntryID

        $dt = $null
        if ($role -eq 'sent') {
          try { $dt = $item.SentOn } catch {}
        }
        if ($null -eq $dt) {
          try { $dt = $item.ReceivedTime } catch {}
        }
        if ($null -eq $dt) {
          try { $dt = $item.LastModificationTime } catch {}
        }
        $dateIso = if ($null -ne $dt) { ([datetime]$dt).ToUniversalTime().ToString('o') } else { (Get-Date).ToUniversalTime().ToString('o') }

        $starred = $false
        try { $starred = ([int]$item.FlagStatus -eq 2) } catch {}

        $unread = $false
        try { $unread = [bool]$item.UnRead } catch {}

        # Focused Inbox classification: MAPI proptag 0x12130003 == 1 means "Other" tab (0 or missing = "Focused")
        $isOther = $false
        if ($role -eq 'inbox') {
          try {
            $ic = $item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x12130003')
            if ([int]$ic -eq 1) { $isOther = $true }
          } catch {}
        }

        if ($isOther -and $skipOther) {
          $taken--
          $hiddenOther++
          Write-JsonLine @{ message = [PSCustomObject]@{
            entryId    = $entryId
            folderRole = $role
            dateIso    = $dateIso
            isOther    = $true
            cached     = $true
          } }
          continue
        }

        # Fast path: skip expensive HTMLBody/Body/Recipients/Header COM reads for emails already cached in SQLite
        if ($knownSet.ContainsKey($entryId)) {
          $check = if ($unjudgedSet.ContainsKey($entryId)) { Read-SenderCheck $item } else { @{} }
          Write-JsonLine @{ message = [PSCustomObject]@{
            entryId    = $entryId
            folderRole = $role
            dateIso    = $dateIso
            isRead     = (-not $unread)
            isStarred  = $starred
            isSent     = ($role -eq 'sent')
            isDraft    = ($role -eq 'drafts')
            isOther    = $isOther
            cached     = $true
            checkHeaders = $check.headers
            hasHeaders = $check.hasHeaders
            senderType = $check.type
          } }
          continue
        }

        if ($role -eq 'inbox' -and -not $isOther) {
          try {
            $hdrs = [string]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x007D001F')
            if ($hdrs -match '(?im)^X-MS-Exchange-Organization-Focused:\s*(false|other)\b') { $isOther = $true }
          } catch {}
        }

        $convId = ''
        try { $convId = [string]$item.ConversationID } catch {}
        if (-not $convId) { $convId = $entryId }

        $check = Read-SenderCheck $item

        $msgIdHdr = ''
        try {
          $msgIdHdr = [string]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x1035001E')
        } catch {}

        $from = Resolve-From $item
        $fromEmail = Limit-JsonBytes $from.email 1024
        $fromName = Limit-JsonBytes $from.name 2048
        if (-not $fromEmail -and $role -eq 'sent') { $fromEmail = $targetEmail }
        $recips = Resolve-Recipients $item

        $bodyText = ''
        try { $bodyText = [string]$item.Body } catch {}
        if ($bodyText.Length -gt 200000) { $bodyText = $bodyText.Substring(0, 200000) }
        $bodyText = Limit-JsonBytes $bodyText 262144

        $bodyHtml = ''
        try { $bodyHtml = [string]$item.HTMLBody } catch {}
        if ($bodyHtml.Length -gt 2097152) { $bodyHtml = $bodyHtml.Substring(0, 2097152) }
        $bodyHtml = Limit-JsonBytes $bodyHtml 3145728

        $hasAtt = $false
        $attList = New-Object System.Collections.ArrayList
        try {
          # Like recipients: no ordinary message has more files than this
          $attCount = [Math]::Min([int]$item.Attachments.Count, 250)
          if ($attCount -gt 0) {
            $inlineCids = Get-InlineCids $bodyHtml
            for ($ai = 1; $ai -le $attCount; $ai++) {
              try {
                $a = $item.Attachments.Item($ai)
                $fn = ''
                try { $fn = [string]$a.FileName } catch {}
                if (-not $fn) { continue }
                # Only skip inline images (referenced via cid: in HTMLBody or marked hidden + image extension);
                # never skip real documents (PDF, XLSX, DOCX, etc.) even if Exchange assigns a Content-ID.
                $cid = ''
                try { $cid = [string]$a.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x3712001F') } catch {}
                $isHidden = $false
                try { $isHidden = [bool]$a.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x7FFE000B') } catch {}
                $isImgExt = $fn -match '\.(png|jpe?g|gif|bmp|webp|avif|svg|ico)$'
                $normCid = Normalize-ContentId $cid
                $isInlineCid = [bool]($normCid -and $inlineCids.Contains($normCid))
                if (-not $isInlineCid -and $isHidden -and $isImgExt) { continue }
                $sz = 0
                try { $sz = [int]$a.Size } catch {}
                $null = $attList.Add([PSCustomObject]@{ filename = (Limit-JsonBytes $fn 1024); size = $sz; index = $ai; contentId = (Limit-JsonBytes $normCid 1024); isInline = $isInlineCid })
              } catch {}
            }
            $hasAtt = (@($attList | Where-Object { -not $_.isInline }).Count -gt 0)
          }
        } catch {}

        $meetingInviteObj = $null
        if ($isMeetingItem) {
          try {
            $appt = $item.GetAssociatedAppointment($false)
            if ($null -ne $appt) {
              $mUid = ''
              try { $mUid = [string]$appt.GlobalAppointmentID } catch {}
              $mStart = ''
              try { $mStart = ([DateTime]$appt.Start).ToUniversalTime().ToString('o') } catch {}
              $mEnd = ''
              try { $mEnd = ([DateTime]$appt.End).ToUniversalTime().ToString('o') } catch {}
              $mOrgName = ''
              $mOrgEmail = ''
              try { $mOrgName = Limit-JsonBytes $appt.Organizer 2048 } catch {}
              try {
                $oe = $appt.GetOrganizer()
                if ($null -ne $oe) {
                  try { $mOrgEmail = [string]$oe.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001E') } catch {}
                  if (-not $mOrgEmail) {
                    try { $ex = $oe.GetExchangeUser(); if ($null -ne $ex) { $mOrgEmail = [string]$ex.PrimarySmtpAddress } } catch {}
                  }
                }
              } catch {}
              $mUrl = ''
              foreach ($pu in @(
                'http://schemas.microsoft.com/mapi/string/{00020329-0000-0000-C000-000000000046}/SkypeTeamsMeetingUrl',
                'http://schemas.microsoft.com/mapi/string/{00020329-0000-0000-C000-000000000046}/OnlineMeetingExternalLink'
              )) {
                if (-not $mUrl) {
                  try {
                    $v = [string]$appt.PropertyAccessor.GetProperty($pu)
                    if ($v -and $v -match '^https?://') { $mUrl = Limit-JsonBytes $v 4096 }
                  } catch {}
                }
              }
              $mAtts = New-Object System.Collections.ArrayList
              try {
                foreach ($mr in $appt.Recipients) {
                  if ($mAtts.Count -ge 500) { break }
                  try {
                    $ma = ''
                    try { $ma = [string]$mr.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001E') } catch {}
                    if (-not $ma) {
                      try { $mex = $mr.AddressEntry.GetExchangeUser(); if ($null -ne $mex) { $ma = [string]$mex.PrimarySmtpAddress } } catch {}
                    }
                    if (-not $ma) { try { $ra = [string]$mr.Address; if ($ra -and -not $ra.StartsWith('/')) { $ma = $ra } } catch {} }
                    $ms = 0; try { $ms = [int]$mr.MeetingResponseStatus } catch {}
                    $mt = 1; try { $mt = [int]$mr.Type } catch {}
                    $null = $mAtts.Add([PSCustomObject]@{ name = (Limit-JsonBytes $mr.Name 2048); email = (Limit-JsonBytes $ma 1024); type = $mt; status = $ms })
                  } catch {}
                }
              } catch {}
              $mMethod = if ($cls -eq 54) { 'CANCEL' } elseif ($cls -eq 53) { 'REQUEST' } else { 'REPLY' }
              # This user's own answer: the appointment's ResponseStatus for a request; for a response item
              # its class (55 = declined, 56 = accepted, 57 = tentative)
              $mResp = 0
              if ($cls -eq 53) { try { $mResp = [int]$appt.ResponseStatus } catch {} }
              elseif ($cls -eq 55) { $mResp = 4 } elseif ($cls -eq 56) { $mResp = 3 } elseif ($cls -eq 57) { $mResp = 2 }
              $mBody = ''
              try {
                $mBody = [string]$appt.Body
                if ($mBody.Length -gt 8000) { $mBody = $mBody.Substring(0, 8000) }
                $mBody = Limit-JsonBytes $mBody 49152
              } catch {}
              $meetingInviteObj = [PSCustomObject]@{
                uid              = $mUid
                summary          = (Limit-JsonBytes $appt.Subject 8192)
                location         = (Limit-JsonBytes $appt.Location 8192)
                description      = $mBody
                startIso         = $mStart
                endIso           = $mEnd
                allDay           = [bool]$appt.AllDayEvent
                organizerName    = $mOrgName
                organizerEmail   = (Limit-JsonBytes $mOrgEmail 1024)
                onlineMeetingUrl = $mUrl
                method           = $mMethod
                responseStatus   = $mResp
                attendees        = @($mAtts)
              }
            }
          } catch {}
        }

        $msgObj = [PSCustomObject]@{
          entryId           = $entryId
          conversationId    = $convId
          internetMessageId = $msgIdHdr
          checkHeaders      = $check.headers
          hasHeaders        = $check.hasHeaders
          senderType        = $check.type
          listUnsubscribe   = $check.listUnsubscribe
          folderRole        = $role
          folderName        = $folderLabel
          fromName          = $fromName
          fromEmail         = $fromEmail
          to                = $recips.to
          cc                = $recips.cc
          bcc               = $recips.bcc
          subject           = (Limit-JsonBytes $item.Subject 8192)
          bodyText          = $bodyText
          bodyHtml          = $bodyHtml
          dateIso           = $dateIso
          isRead            = (-not $unread)
          isStarred         = $starred
          isSent            = ($role -eq 'sent')
          isDraft           = ($role -eq 'drafts')
          hasAttachments    = $hasAtt
          attachments       = @($attList)
          meetingInvite     = $meetingInviteObj
          isOther           = $isOther
          cached            = $false
        }
        $line = ConvertTo-Json -InputObject @{ message = $msgObj } -Depth 6 -Compress
        # One message never outgrows 4 MB of output: one still too large after the field limits
        # (thousands of recipients or attachments) is stored without its body, recipients and files
        if ([Text.Encoding]::UTF8.GetByteCount($line) -gt 4194304) {
          $msgObj.bodyText = 'This message is too large to show in EveryBox. Open it in Outlook to read it.'
          $msgObj.bodyHtml = ''
          $msgObj.to = @()
          $msgObj.cc = @()
          $msgObj.bcc = @()
          $msgObj.hasAttachments = $false
          $msgObj.attachments = @()
          $msgObj.meetingInvite = $null
          $line = ConvertTo-Json -InputObject @{ message = $msgObj } -Depth 6 -Compress
        }
        [Console]::Out.WriteLine($line)
      } catch {}
    }
  } catch {}
}

try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $store = Find-TargetStore $ns $targetEmail $targetStore
  if ($null -eq $store) {
    throw "Outlook store not found for $targetEmail. Make sure Classic Outlook is open and signed into this account."
  }

  $root = $store.GetRootFolder()

  if ($singlePath) {
    function Find-ByPath($f, $depth) {
      if ($depth -gt 4) { return $null }
      if ([string]$f.FolderPath -eq $singlePath) { return $f }
      foreach ($sub in $f.Folders) {
        $hit = Find-ByPath $sub ($depth + 1)
        if ($null -ne $hit) { return $hit }
      }
      return $null
    }
    $targetF = Find-ByPath $root 0
    if ($null -ne $targetF) {
      Read-FolderMessages $targetF 'custom' ([string]$targetF.Name) 50
    }
    if ($script:cutShort) { Write-JsonLine @{ cutShort = $true } }
    exit 0
  }

  $stdDefs = @(
    @{ id = 6;  role = 'inbox';  limit = ${inboxLimit} }
    @{ id = 5;  role = 'sent';   limit = ${sentLimit} }
    @{ id = 16; role = 'drafts'; limit = ${otherLimit} }
    @{ id = 23; role = 'junk';   limit = ${otherLimit} }
    @{ id = 3;  role = 'trash';  limit = ${otherLimit} }
  )

  $seenPaths = @{}
  foreach ($def in $stdDefs) {
    try {
      $f = $store.GetDefaultFolder($def.id)
      if ($null -eq $f) { continue }
      $fp = [string]$f.FolderPath
      $seenPaths[$fp.ToLower()] = $true
      $tot = 0; $unr = 0
      try { $tot = [int]$f.Items.Count } catch {}
      try { $unr = if ($def.role -eq 'sent') { 0 } else { [int]$f.UnReadItemCount } } catch {}
      Write-JsonLine @{ folder = [PSCustomObject]@{
        name        = [string]$f.Name
        path        = $fp
        role        = $def.role
        totalCount  = $tot
        unreadCount = $unr
      } }
      Read-FolderMessages $f $def.role ([string]$f.Name) $def.limit
    } catch {}
  }

  # Walk custom & Archive mail folders on initial sync and every 10 minutes (skipping on fast 1-min polls)
  if ($walkCustom) {
    function Walk-MailFolders($parent, $prefix, $depth) {
      if ($depth -gt 2) { return }
      foreach ($sub in $parent.Folders) {
        try {
          if ($sub.DefaultItemType -ne 0) { continue }
          $fp = [string]$sub.FolderPath
          $nm = [string]$sub.Name
          if ($nm -match '^(Outbox|Sync Issues|Conversation Action Settings|Quick Step Settings|ExternalContacts|RSS Feeds|Search Folders|Suggested Contacts|Yammer Root|Files)$') { continue }
          $displayName = if ($prefix) { "$prefix/$nm" } else { $nm }
          if (-not $seenPaths.ContainsKey($fp.ToLower())) {
            $seenPaths[$fp.ToLower()] = $true
            $role = if ($nm -match '^Archive$') { 'archive' } else { 'custom' }
            $tot = 0; $unr = 0
            try { $tot = [int]$sub.Items.Count } catch {}
            try { $unr = [int]$sub.UnReadItemCount } catch {}
            Write-JsonLine @{ folder = [PSCustomObject]@{
              name        = $displayName
              path        = $fp
              role        = $role
              totalCount  = $tot
              unreadCount = $unr
            } }
            if ($role -eq 'archive') {
              Read-FolderMessages $sub 'archive' $nm ${otherLimit}
            }
          }
          Walk-MailFolders $sub $displayName ($depth + 1)
        } catch {}
      }
    }
    Walk-MailFolders $root '' 0
  }
  if ($script:cutShort) { Write-JsonLine @{ cutShort = $true } }
} catch {
  Write-JsonLine @{ error = $_.Exception.Message }
}
`

  // One line per folder and per message, so one large message cannot fail the whole sync
  const raw: { folders: RawComFolder[]; messages: RawComMessage[]; error?: string } = { folders: [], messages: [] }
  // Not every message was looked at, so one that is missing from the answer is not one that is gone
  let cutShort = false
  let timeoutError: Error | undefined
  try {
    const records = (await runPowerShellJsonLines(script, 120_000, (error) => {
      timeoutError = error
      cutShort = true
    })) as {
      folder?: RawComFolder
      message?: RawComMessage
      cutShort?: boolean
      error?: string
    }[]
    for (const record of records) {
      if (record.folder) raw.folders.push(record.folder)
      if (record.message) raw.messages.push(record.message)
      if (record.cutShort) cutShort = true
      if (record.error) raw.error = record.error
    }
  } finally {
    try {
      unlinkSync(knownFile)
    } catch {
      // ignore cleanup errors
    }
  }

  if (raw.error) {
    throw new Error(raw.error)
  }
  if (!singleFolder && !isIncremental) db.setRawKv(firstReadKey, cutShort ? 'cut short' : 'done')

  const walkedAllFolders = shouldWalkCustomFolders && !timeoutError
  if (walkedAllFolders) {
    lastFolderWalkByAccount.set(account.id, Date.now())
  }

  const computeOutlookParentPath = (folderPath: string): string | null => {
    if (!folderPath.startsWith('\\\\')) return null
    const parts = folderPath.slice(2).split('\\')
    if (parts.length <= 2) return null
    return '\\\\' + parts.slice(0, -1).join('\\')
  }

  const liveFolderPaths: string[] = []
  for (const f of raw.folders || []) {
    liveFolderPaths.push(f.path)
    db.upsertFolder({
      id: `${account.id}|${f.path}`,
      accountId: account.id,
      remoteId: f.path,
      name: f.name,
      path: f.path,
      parentPath: computeOutlookParentPath(f.path),
      delimiter: '\\',
      role: f.role,
      totalCount: f.totalCount,
      unreadCount: f.role === 'sent' ? 0 : f.unreadCount,
      isSelectable: true
    })
  }
  if (walkedAllFolders && liveFolderPaths.length > 0) {
    db.pruneMissingFolders(account.id, liveFolderPaths)
  }

  const settings = db.getSettings()
  const focusedMode = account.outlookFocusedMode || 'all'
  const skippedOtherEntryIds: string[] = []
  const liveByRole = new Map<Folder['role'], { ids: string[]; minDateMs?: number; rawCount: number }>()
  const noteRawSeen = (role: Folder['role'], dateMs: number, keptEntryId?: string) => {
    const cur = liveByRole.get(role) || { ids: [], minDateMs: undefined, rawCount: 0 }
    cur.rawCount += 1
    if (cur.minDateMs === undefined || dateMs < cur.minDateMs) {
      cur.minDateMs = dateMs
    }
    if (keptEntryId) cur.ids.push(keptEntryId)
    liveByRole.set(role, cur)
  }
  const { server: authServer, sample } = learnAuthServerOverTime(
    db.getRawKv(authSampleKey),
    raw.messages
      // Colleagues' mail often has no result, and says nothing about whether the server checks the rest
      .filter((m) => m.folderRole === 'inbox' && m.hasHeaders && m.senderType !== 'EX')
      .map((m) => ({ key: m.entryId, headers: m.checkHeaders, receivedAt: Date.parse(m.dateIso) }))
  )
  db.setRawKv(authSampleKey, sample)
  // Mail that never left the organization has no transport headers, and Exchange itself knows who sent it. Some of
  // it has headers without a word on the sender: that is not a check the sender failed.
  const judge = (m: RawComMessage, from: string): ReturnType<typeof judgeSender> => {
    if (!m.hasHeaders) return { verified: m.senderType === 'EX', refused: false }
    const verdict = judgeSender(m.checkHeaders || '', from, authServer)
    return m.senderType === 'EX' && !verdict.verified && !verdict.refused ? { verified: undefined, refused: false } : verdict
  }
  let synced = 0
  let processedInSlice = 0
  const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r))

  for (const m of raw.messages || []) {
    const dateMs = Date.parse(m.dateIso) || Date.now()
    if (m.folderRole === 'inbox' && m.isOther && focusedMode === 'focused-only') {
      skippedOtherEntryIds.push(m.entryId)
      noteRawSeen('inbox', dateMs)
      continue
    }
    noteRawSeen(m.folderRole, dateMs, m.entryId)

    // Fast path for already-cached emails: only sync read/star flag changes without re-parsing HTML
    if (m.cached) {
      db.updateLocalMessageFlagsByRemoteId(account.id, m.entryId, m.isSent ? true : m.isRead, m.isStarred)
      const stored = m.senderType == null ? undefined : unjudged.get(m.entryId)
      if (stored) {
        db.setSenderVerdict(stored.id, judge(m, stored.from))
        senderChecksRead.add(readKey(m.entryId, authServer))
      }
      processedInSlice += 1
      if (processedInSlice % 15 === 0) {
        await yieldToLoop()
      }
      continue
    }

    const from: EmailAddress = {
      name: m.fromName || m.fromEmail || account.name,
      email: m.fromEmail || ''
    }
    const sender = judge(m, from.email)
    const toList = Array.isArray(m.to) ? m.to : []
    const ccList = Array.isArray(m.cc) ? m.cc : []
    const escapedText = (m.bodyText || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const rawHtml = m.bodyHtml || `<p>${escapedText.replace(/\n/g, '<br/>')}</p>`
    const stripped = settings.privacy.stripTrackingPixels
      ? stripTrackingPixels(rawHtml)
      : { html: rawHtml, trackersBlocked: 0 }
    const cleanHtml = stripped.html
    const trackersBlocked = stripped.trackersBlocked

    const unsub = parseListUnsubscribe(m.listUnsubscribe || undefined)
    const hasUnsub =
      Boolean(unsub.url || unsub.mailto) || /unsubscribe/i.test(m.bodyText || '') || /unsubscribe/i.test(rawHtml)
    const category =
      m.folderRole === 'inbox' && focusedMode === 'other-to-updates'
        ? m.isOther
          ? 'updates'
          : 'people'
        : classifyCategory({
            from,
            subject: m.subject || '',
            hasListUnsubscribe: hasUnsub,
            isAutoSubmitted: false,
            isSent: m.isSent
          })
    const signInCode = m.isSent ? undefined : extractSignInCode(m.subject || '', m.bodyText || '')
    const scamWarning = m.isSent ? undefined : detectScamWarning(from, m.subject || '')

    const remoteThreadId = m.conversationId || m.entryId
    const threadId = `${account.id}|${remoteThreadId}`
    const msgId = `${account.id}|${m.entryId}`

    const rawAtts = Array.isArray(m.attachments)
      ? m.attachments
      : m.attachments
        ? [m.attachments as { filename: string; size: number; index: number; contentId?: string; isInline?: boolean }]
        : []

    let calendarInvite: CalendarInvite | undefined
    if (m.meetingInvite && (m.meetingInvite.startIso || m.meetingInvite.summary)) {
      const mi = m.meetingInvite
      const rawAttList = Array.isArray(mi.attendees) ? mi.attendees : []
      let normalized: ReturnType<typeof normalizeEventDescription> = { description: mi.description || '' }
      try {
        normalized = normalizeEventDescription(mi.description || m.bodyText || '', m.bodyHtml || undefined)
      } catch (err) {
        // The sender writes this text; one that cannot be read must not keep the rest of the mail from arriving
        console.error('[EveryBox Outlook] A meeting description could not be read:', err instanceof Error ? err.message : String(err))
      }
      const meetingUrl =
        (mi.onlineMeetingUrl && /^https?:\/\//i.test(mi.onlineMeetingUrl)
          ? cleanExtractedUrl(mi.onlineMeetingUrl)
          : undefined) ||
        extractMeetingUrl(`${mi.location || ''}\n${normalized.description}`, normalized.descriptionHtml)

      calendarInvite = {
        uid: mi.uid || m.entryId,
        summary: mi.summary || m.subject || 'Calendar Invitation',
        description: normalized.description || undefined,
        descriptionHtml: normalized.descriptionHtml,
        location: mi.location || undefined,
        meetingUrl,
        startIso: mi.startIso || new Date(dateMs).toISOString(),
        endIso: mi.endIso || new Date(dateMs + 3600_000).toISOString(),
        allDay: Boolean(mi.allDay),
        organizerName: mi.organizerName || from.name || undefined,
        organizerEmail: mi.organizerEmail || from.email || undefined,
        attendees: rawAttList
          .filter((a) => a.email || a.name)
          .map((a) => ({
            name: a.name || undefined,
            email: a.email || '',
            status: normalizeAttendeeStatus(a.status),
            optional: a.type === 2 ? true : undefined,
            organizer: a.status === 1 ? true : undefined
          })),
        method: mi.method,
        status: mi.method === 'CANCEL' ? 'CANCELLED' : outlookResponseToInviteStatus(mi.responseStatus),
        rawIcs: ''
      }
    }

    const msg: Message = {
      id: msgId,
      accountId: account.id,
      threadId,
      remoteId: m.entryId,
      messageIdHeader: m.internetMessageId || undefined,
      from,
      to: toList,
      cc: ccList,
      bcc: Array.isArray(m.bcc) ? m.bcc : [],
      subject: m.subject || '(No subject)',
      snippet: (m.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 180),
      bodyText: m.bodyText || '',
      bodyHtml: cleanHtml,
      date: dateMs,
      isRead: m.isSent ? true : m.isRead,
      isStarred: m.isStarred,
      isDraft: m.isDraft,
      isSent: m.isSent,
      folderRole: m.folderRole,
      folderName: m.folderName || 'Inbox',
      labels: [m.folderName || 'Inbox'],
      category,
      hasAttachments: rawAtts.some((a) => !a.isInline),
      attachments: rawAtts.map((a) => {
        const lower = (a.filename || '').toLowerCase()
        const mimeType = lower.endsWith('.png')
          ? 'image/png'
          : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
            ? 'image/jpeg'
            : lower.endsWith('.gif')
              ? 'image/gif'
              : lower.endsWith('.webp')
                ? 'image/webp'
                : lower.endsWith('.bmp')
                  ? 'image/bmp'
                  : lower.endsWith('.avif')
                    ? 'image/avif'
                    : 'application/octet-stream'
        return {
          id: `${msgId}|att-${a.index}`,
          messageId: msgId,
          filename: a.filename,
          mimeType,
          size: Number(a.size || 0),
          contentId: a.contentId ? normalizeOutlookContentId(String(a.contentId)) || undefined : undefined,
          isInline: Boolean(a.isInline),
          remoteAttachmentId: String(a.index)
        }
      }),
      signInCode,
      trackersBlocked,
      unsubscribeUrl: unsub.url,
      unsubscribeMailto: unsub.mailto,
      scamWarning,
      calendarInvite,
      senderVerified: sender.verified
    }
    if (calendarInvite && sender.refused) calendarInvite.senderRefused = true

    db.upsertMessageAndThread(msg, remoteThreadId)
    synced++
    // Yield to the event loop between messages so UI IPC calls stay responsive during Outlook syncs
    await yieldToLoop()
  }

  // Reconcile synced standard folders against live Outlook EntryIDs so emails deleted or moved
  // in Outlook Webmail / mobile / Classic Outlook disappear from EveryBox on the next sync.
  if (!singleFolder && !cutShort) {
    const limitsByRole: Partial<Record<Folder['role'], number>> = {
      inbox: inboxLimit,
      drafts: otherLimit,
      junk: otherLimit,
      trash: otherLimit,
      archive: otherLimit
    }
    for (const role of ['inbox', 'drafts', 'junk', 'trash', 'archive'] as Folder['role'][]) {
      const folderMeta = (raw.folders || []).find((f) => f.role === role)
      if (!folderMeta) continue
      const bucket = liveByRole.get(role)
      const limit = limitsByRole[role] || 30
      if (!bucket || bucket.rawCount === 0) {
        if (folderMeta.totalCount === 0) {
          if (db.reconcileFolderMessagesChunked) {
            await db.reconcileFolderMessagesChunked(account.id, role, [])
          } else {
            db.reconcileFolderMessages(account.id, role, [])
          }
        }
        continue
      }
      // If we read the entire folder (< limit), reconcile everything; otherwise reconcile within the fetched date window
      const minDateMs = bucket.rawCount < limit ? undefined : bucket.minDateMs
      if (db.reconcileFolderMessagesChunked) {
        await db.reconcileFolderMessagesChunked(account.id, role, bucket.ids, minDateMs)
      } else {
        db.reconcileFolderMessages(account.id, role, bucket.ids, minDateMs)
      }
      await yieldToLoop()
    }
  }

  // If Focused-only mode is enabled, purge any previously synced "Other" items locally (never touches Exchange)
  if (focusedMode === 'focused-only' && skippedOtherEntryIds.length > 0) {
    db.removeLocalMessagesByRemoteIds(account.id, skippedOtherEntryIds)
  }

  // Reconcile Inbox folder badge counts in Focused-only mode so sidebar counts reflect Focused items only
  if (focusedMode === 'focused-only') {
    const inboxFolder = (raw.folders || []).find((f) => f.role === 'inbox')
    if (inboxFolder) {
      const localCounts = db.getMailboxCounts([account.id])
      db.upsertFolder({
        id: `${account.id}|${inboxFolder.path}`,
        accountId: account.id,
        remoteId: inboxFolder.path,
        name: inboxFolder.name,
        path: inboxFolder.path,
        role: 'inbox',
        totalCount: localCounts.inboxTotal || 0,
        unreadCount: localCounts.inbox || 0
      })
    }
  }

  // What was read is stored, so the next sync starts further on
  if (timeoutError) throw timeoutError
  return cutShort ? { synced, cutShort } : { synced }
}

export async function sendOrSaveOutlookComMessage(
  account: Account,
  payload: SendEmailPayload,
  mode: 'send' | 'draft'
): Promise<{ ok: boolean; draftRemoteId?: string; error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Classic Outlook Desktop is only available on Windows.' }
  }

  const abortNote = mode === 'draft' ? 'Draft was not saved.' : 'Nothing was sent.'
  const attachmentSpecs: Array<
    | { kind: 'local'; path: string; filename: string }
    | { kind: 'remote'; remoteMessageId: string; remoteAttachmentId: string; filename: string }
  > = []

  for (const att of payload.attachments || []) {
    const label = att.filename || att.id || 'attachment'
    if (att.localPath) {
      try {
        accessSync(att.localPath, constants.R_OK)
      } catch {
        return {
          ok: false,
          error: `Could not read attachment "${label}". ${abortNote}`
        }
      }
      attachmentSpecs.push({ kind: 'local', path: att.localPath, filename: label })
    } else if (att.remoteMessageId) {
      attachmentSpecs.push({
        kind: 'remote',
        remoteMessageId: att.remoteMessageId,
        remoteAttachmentId: att.remoteAttachmentId || '',
        filename: label
      })
    } else {
      return {
        ok: false,
        error: `Attachment "${label}" has no readable file source. ${abortNote}`
      }
    }
  }

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const { html: outgoingHtml } = prepareOutgoingBodies(payload.bodyText, payload.bodyHtml)
  const data = [
    (payload.to || []).join('; '),
    (payload.cc || []).join('; '),
    (payload.bcc || []).join('; '),
    payload.subject || '(No subject)',
    outgoingHtml,
    JSON.stringify(attachmentSpecs)
  ]
  const replyToB64 = toB64((payload.replyToMessageId || '').replace(/[\r\n]+/g, ' ').trim())
  const draftEntryIdB64 = toB64(
    mode === 'draft' && payload.draftRemoteId && !payload.draftRemoteId.startsWith('local-draft-')
      ? payload.draftRemoteId
      : ''
  )
  const abortNoteB64 = toB64(abortNote)

  const script = `
${PS_COMMON_HELPERS}
$tempAttDirs = New-Object System.Collections.ArrayList
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $targetEmail = (From-B64 '${emailB64}').ToLower()
  $targetStore = From-B64 '${storeB64}'
  $mode = From-B64 '${toB64(mode === 'draft' ? 'draft' : 'send')}'
  $draftEntryId = From-B64 '${draftEntryIdB64}'
  $replyTo = From-B64 '${replyToB64}'
  $abortNote = From-B64 '${abortNoteB64}'

  $sendAs = $null
  foreach ($acc in $ns.Accounts) {
    try {
      if (([string]$acc.SmtpAddress).ToLower() -eq $targetEmail) {
        $sendAs = $acc
        break
      }
    } catch {}
  }
  # Never fall back to Outlook's default account: the message would go out under a different address
  if ($null -eq $sendAs) {
    throw 'No Outlook account sends as this address. Add it as an account in Outlook, then try again.'
  }

  $store = $null
  try { $store = $sendAs.DeliveryStore } catch {}
  if ($null -eq $store) {
    try { $store = Find-TargetStore $ns $targetEmail $targetStore } catch {}
  }

  $mail = $null
  $reusedDraft = $false
  if ($mode -eq 'draft' -and $draftEntryId) {
    try {
      $existing = if ($null -ne $store -and $store.StoreID) { $ns.GetItemFromID($draftEntryId, $store.StoreID) } else { $ns.GetItemFromID($draftEntryId) }
      if ($null -ne $existing) {
        $inDrafts = $true
        try {
          $draftsFolder = if ($null -ne $store) { $store.GetDefaultFolder(16) } else { $null }
          if ($null -ne $draftsFolder -and $null -ne $existing.Parent) {
            $inDrafts = [bool]$ns.CompareEntryIDs([string]$existing.Parent.EntryID, [string]$draftsFolder.EntryID)
          }
        } catch {}
        if ($inDrafts) {
          $mail = $existing
          $reusedDraft = $true
        }
      }
    } catch {}
  }
  if ($null -eq $mail) {
    $mail = $outlook.CreateItem(0)
  }

  # A plain assignment to SendUsingAccount is silently ignored when Outlook is driven from
  # PowerShell, which leaves the default account as the sender. Setting the property through
  # reflection is the form Outlook honors; the read-back below proves it took.
  [void]$mail.GetType().InvokeMember('SendUsingAccount', [Reflection.BindingFlags]::SetProperty, $null, $mail, @($sendAs))
  if (([string]$mail.SendUsingAccount.SmtpAddress).ToLower() -ne $targetEmail) {
    throw 'Outlook did not accept this address as the sender. Nothing was sent.'
  }

  $mail.To = From-B64 $data[0]
  $cc = From-B64 $data[1]
  if ($cc -or $reusedDraft) { $mail.CC = $cc }
  $bcc = From-B64 $data[2]
  if ($bcc -or $reusedDraft) { $mail.BCC = $bcc }
  $mail.Subject = From-B64 $data[3]
  $mail.HTMLBody = From-B64 $data[4]

  if ($replyTo) {
    try {
      $mail.PropertyAccessor.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x1042001F', $replyTo)
    } catch {
      try { $mail.PropertyAccessor.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x1042001E', $replyTo) } catch {}
    }
    try {
      $mail.PropertyAccessor.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x1039001F', $replyTo)
    } catch {
      try { $mail.PropertyAccessor.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x1039001E', $replyTo) } catch {}
    }
  }

  if ($reusedDraft) {
    try {
      for ($ai = [int]$mail.Attachments.Count; $ai -ge 1; $ai--) {
        $mail.Attachments.Remove($ai)
      }
    } catch {}
  }

  $attJson = From-B64 $data[5]
  $attSpecs = if ($attJson -and $attJson -ne '[]') { @(ConvertFrom-Json $attJson) } else { @() }
  foreach ($spec in $attSpecs) {
    if ($null -eq $spec) { continue }
    $label = if ($spec.filename) { [string]$spec.filename } else { 'attachment' }
    if ($spec.kind -eq 'local') {
      $ap = [string]$spec.path
      if (-not $ap -or -not (Test-Path -LiteralPath $ap -PathType Leaf)) {
        throw "Could not read attachment '$label'. $abortNote"
      }
      try {
        $null = $mail.Attachments.Add($ap)
      } catch {
        throw "Failed to attach '$label': $($_.Exception.Message). $abortNote"
      }
    } elseif ($spec.kind -eq 'remote') {
      $srcId = [string]$spec.remoteMessageId
      $srcAttId = [string]$spec.remoteAttachmentId
      $srcItem = $null
      try {
        $srcItem = if ($null -ne $store -and $store.StoreID) { $ns.GetItemFromID($srcId, $store.StoreID) } else { $ns.GetItemFromID($srcId) }
      } catch {}
      if ($null -eq $srcItem) {
        try { $srcItem = $ns.GetItemFromID($srcId) } catch {}
      }
      if ($null -eq $srcItem) {
        throw "Could not find source message for attachment '$label'. $abortNote"
      }
      $srcAtt = $null
      $idx = 0
      if ([int]::TryParse($srcAttId, [ref]$idx) -and $idx -ge 1 -and $idx -le [int]$srcItem.Attachments.Count) {
        $srcAtt = $srcItem.Attachments.Item($idx)
      }
      if ($null -eq $srcAtt -and $label) {
        for ($si = 1; $si -le [int]$srcItem.Attachments.Count; $si++) {
          $cand = $srcItem.Attachments.Item($si)
          if (([string]$cand.FileName).ToLower() -eq $label.ToLower()) {
            $srcAtt = $cand
            break
          }
        }
      }
      if ($null -eq $srcAtt) {
        throw "Could not find remote attachment '$label'. $abortNote"
      }
      $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('everybox-att-' + [guid]::NewGuid().ToString('N'))
      $null = New-Item -ItemType Directory -Path $tmpDir -Force
      $null = $tempAttDirs.Add($tmpDir)
      $safeLeaf = [System.IO.Path]::GetFileName($label)
      if (-not $safeLeaf) { $safeLeaf = 'attachment.bin' }
      foreach ($badChar in [System.IO.Path]::GetInvalidFileNameChars()) {
        $safeLeaf = $safeLeaf.Replace($badChar, '_')
      }
      $tmpFile = Join-Path $tmpDir $safeLeaf
      try {
        $srcAtt.SaveAsFile($tmpFile)
        if (-not (Test-Path -LiteralPath $tmpFile -PathType Leaf)) {
          throw 'Saved attachment file was not created.'
        }
        $null = $mail.Attachments.Add($tmpFile)
      } catch {
        throw "Failed to attach '$label': $($_.Exception.Message). $abortNote"
      }
    } else {
      throw "Unsupported attachment source for '$label'. $abortNote"
    }
  }

  if ($mode -eq 'draft') {
    $mail.Save()
    $savedEntryId = ''
    try { $savedEntryId = [string]$mail.EntryID } catch {}
    if ($savedEntryId) {
      ConvertTo-Json -InputObject @{ ok = $true; draftRemoteId = $savedEntryId } -Compress
    } else {
      ConvertTo-Json -InputObject @{ ok = $true } -Compress
    }
  } else {
    $mail.Send()
    ConvertTo-Json -InputObject @{ ok = $true } -Compress
  }
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
} finally {
  foreach ($td in $tempAttDirs) {
    try { Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  }
}
`

  try {
    return await runPowerShellJson<{ ok: boolean; draftRemoteId?: string; error?: string }>(script, mode === 'send' ? 90_000 : 30_000, data)
  } catch (err) {
    if (mode === 'send' && /did not finish within|returned no data/.test(String(err))) throw new MaybeSentError(err)
    throw err
  }
}

export interface OutlookComAttachmentExportItem {
  id: string
  filename: string
  destPath: string
  contentId?: string
}

export interface OutlookComAttachmentExportOutcome {
  ok: boolean
  error?: string
}

/**
 * Exports multiple attachments (such as inline `cid:` images) from one Classic Outlook message in a single
 * PowerShell/COM `GetItemFromID` session, preserving STA serialization via `enqueueOutlookCom`.
 */
export async function saveOutlookComAttachmentsBatch(
  entryId: string,
  items: OutlookComAttachmentExportItem[]
): Promise<Map<string, OutlookComAttachmentExportOutcome>> {
  const outcomes = new Map<string, OutlookComAttachmentExportOutcome>()
  if (items.length === 0) return outcomes
  if (process.platform !== 'win32') {
    for (const item of items) outcomes.set(item.id, { ok: false, error: 'Only available on Windows.' })
    return outcomes
  }

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $entryId = From-B64 $data[0]
  $reqItems = ConvertFrom-Json (From-B64 $data[1])

  $item = $ns.GetItemFromID($entryId)
  if ($null -eq $item) { throw 'Message not found in Outlook.' }

  $atts = @()
  for ($i = 1; $i -le $item.Attachments.Count; $i++) {
    $a = $item.Attachments.Item($i)
    $cid = ''
    try {
      $rawCid = [string]$a.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x3712001F')
      if ($rawCid) {
        $rawCid = $rawCid.Trim().Trim('<', '>')
        try { $rawCid = [System.Uri]::UnescapeDataString($rawCid) } catch {}
        $cid = $rawCid.Trim().Trim('<', '>').ToLower()
      }
    } catch {}
    $atts += [pscustomobject]@{
      Obj  = $a
      Name = ([string]$a.FileName).ToLower()
      Cid  = $cid
    }
  }

  $results = @{}
  foreach ($req in $reqItems) {
    $rid = [string]$req.id
    $wantCid = if ($req.contentId) { ([string]$req.contentId).Trim().Trim('<', '>').ToLower() } else { '' }
    $wantName = if ($req.filename) { ([string]$req.filename).ToLower() } else { '' }
    $matched = $null
    if ($wantCid) {
      foreach ($entry in $atts) {
        if ($entry.Cid -and $entry.Cid -eq $wantCid) { $matched = $entry.Obj; break }
      }
    }
    if ($null -eq $matched -and $wantName) {
      foreach ($entry in $atts) {
        if ($entry.Name -eq $wantName) { $matched = $entry.Obj; break }
      }
    }
    if ($null -eq $matched) {
      $results[$rid] = @{ ok = $false; error = 'Attachment not found on message.' }
      continue
    }
    try {
      $matched.SaveAsFile([string]$req.destPath)
      $results[$rid] = @{ ok = $true }
    } catch {
      $results[$rid] = @{ ok = $false; error = $_.Exception.Message }
    }
  }
  ConvertTo-Json -InputObject @{ ok = $true; results = $results } -Depth 4 -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`
  const res = await runPowerShellJson<{
    ok: boolean
    error?: string
    results?: Record<string, { ok?: boolean; error?: string }>
  }>(script, 60_000, [entryId, JSON.stringify(items)])

  if (!res.ok) {
    const errMsg = res.error || 'Classic Outlook could not export attachments.'
    for (const item of items) outcomes.set(item.id, { ok: false, error: errMsg })
    return outcomes
  }
  for (const item of items) {
    const r = res.results?.[item.id]
    outcomes.set(item.id, r ? { ok: Boolean(r.ok), error: r.error } : { ok: false, error: 'Attachment export missing.' })
  }
  return outcomes
}

export async function saveOutlookComAttachment(
  entryId: string,
  filename: string,
  destPath: string
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: false, error: 'Only available on Windows.' }
  const entryB64 = toB64(entryId)
  const fileB64 = toB64(filename)
  const destB64 = toB64(destPath)

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $entryId = From-B64 '${entryB64}'
  $targetName = (From-B64 '${fileB64}').ToLower()
  $dest = From-B64 '${destB64}'

  $item = $ns.GetItemFromID($entryId)
  if ($null -eq $item) { throw 'Message not found in Outlook.' }
  $saved = $false
  for ($i = 1; $i -le $item.Attachments.Count; $i++) {
    $a = $item.Attachments.Item($i)
    if (([string]$a.FileName).ToLower() -eq $targetName) {
      $a.SaveAsFile($dest)
      $saved = $true
      break
    }
  }
  if (-not $saved) { throw 'Attachment not found on message.' }
  ConvertTo-Json -InputObject @{ ok = $true } -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`
  return runPowerShellJson<{ ok: boolean; error?: string }>(script, 30_000)
}

/** Outlook's OlResponseStatus for this user's own answer, as the invite card stores it. */
export function outlookResponseToInviteStatus(code: number | undefined): CalendarInvite['status'] {
  if (code === 3) return 'ACCEPTED'
  if (code === 2) return 'TENTATIVE'
  if (code === 4) return 'DECLINED'
  return 'NEEDS-ACTION'
}

// OlMeetingResponse values for AppointmentItem.Respond
const OUTLOOK_MEETING_RESPONSE = { tentative: 2, accepted: 3, declined: 4 } as const

/**
 * Answers a meeting request the way Outlook's own Accept / Tentative / Decline buttons do: the response
 * goes to the organizer and Outlook updates its calendar (a declined meeting is taken off it).
 * Respond(response, noUI = true) only builds the response; it is sent explicitly.
 */
export async function respondOutlookMeeting(
  entryId: string,
  response: 'accepted' | 'tentative' | 'declined'
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: false, error: 'Only available on Windows.' }
  const code = OUTLOOK_MEETING_RESPONSE[response]
  if (!code) return { ok: false, error: 'Invalid RSVP response.' }

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $item = $ns.GetItemFromID((From-B64 '${toB64(entryId)}'))
  if ($null -eq $item) { throw 'This invite is no longer in Outlook.' }
  # 53 = olMeetingRequest
  if ([int]$item.Class -ne 53) { throw 'This email is not a meeting request.' }
  $appt = $item.GetAssociatedAppointment($true)
  if ($null -eq $appt) { throw 'Outlook could not find the meeting on your calendar.' }
  # 7 = olMeetingReceivedAndCanceled
  if ([int]$appt.MeetingStatus -eq 7) { throw 'This meeting has been cancelled.' }
  $reply = $appt.Respond(${code}, $true)
  if ($null -ne $reply) { $reply.Send() }
  if (${code} -eq 4) {
    # Outlook normally removes a declined meeting itself; make sure it is gone
    try { $appt.Delete() } catch {}
  }
  Write-JsonLine @{ ok = $true }
} catch {
  Write-JsonLine @{ ok = $false; error = $_.Exception.Message }
}
`
  const [res] = (await runPowerShellJsonLines(script, 45_000)) as { ok: boolean; error?: string }[]
  return res || { ok: false, error: 'Outlook did not answer.' }
}

// "Remove from calendar" for a meeting the organizer cancelled, or an update that no longer lists this
// user. Outlook itself picks the appointment (the single occurrence or the whole series), and only one
// it shows as cancelled, or a request whose attendees no longer include `selfEmail`, is deleted.
export async function removeOutlookCancelledMeeting(
  entryId: string,
  selfEmail = ''
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: false, error: 'Only available on Windows.' }

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $item = $ns.GetItemFromID((From-B64 '${toB64(entryId)}'))
  if ($null -eq $item) { throw 'Message not found in Outlook.' }
  $cls = [int]$item.Class
  # 54 = olMeetingCancellation
  if ($cls -eq 54) {
    $appt = $item.GetAssociatedAppointment($false)
    # 7 = olMeetingReceivedAndCanceled: an appointment Outlook does not itself show as cancelled is left alone
    if ($null -ne $appt -and [int]$appt.MeetingStatus -eq 7) { $appt.Delete() }
  } elseif ($cls -eq 53) {
    # A request: only when Outlook shows the meeting cancelled, or the request no longer lists this user
    $appt = $item.GetAssociatedAppointment($false)
    if ($null -eq $appt) { throw 'Outlook could not find the meeting on your calendar.' }
    if ([int]$appt.MeetingStatus -eq 7) {
      $appt.Delete()
    } else {
      # Removed attendee: the request must come from the meeting's organizer and no longer list this user
      $self = (From-B64 '${toB64(selfEmail.trim().toLowerCase())}')
      if (-not $self) { throw 'Outlook still shows you invited to this meeting.' }
      $listed = $false
      foreach ($r in $item.Recipients) {
        $a = ''
        try { $a = [string]$r.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001E') } catch {}
        if (-not $a) { try { $ex = $r.AddressEntry.GetExchangeUser(); if ($null -ne $ex) { $a = [string]$ex.PrimarySmtpAddress } } catch {} }
        if (-not $a) { try { $a = [string]$r.Address } catch {} }
        if ($a -and $a.Trim().ToLower() -eq $self) { $listed = $true; break }
      }
      $sender = [string](Resolve-From $item).email
      $organizer = ''
      try {
        $oe = $appt.GetOrganizer()
        if ($null -ne $oe) {
          try { $organizer = [string]$oe.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001E') } catch {}
          if (-not $organizer) { try { $ex = $oe.GetExchangeUser(); if ($null -ne $ex) { $organizer = [string]$ex.PrimarySmtpAddress } } catch {} }
          if (-not $organizer) { try { $organizer = [string]$oe.Address } catch {} }
        }
      } catch {}
      $fromOrganizer = $sender -and $organizer -and ($sender.Trim().ToLower() -eq $organizer.Trim().ToLower())
      if ($listed -or -not $fromOrganizer) { throw 'Outlook still shows you invited to this meeting.' }
      $appt.Delete()
    }
  } else {
    throw 'This email is not a meeting cancellation.'
  }
  Write-JsonLine @{ ok = $true }
} catch {
  Write-JsonLine @{ ok = $false; error = $_.Exception.Message }
}
`
  const [res] = (await runPowerShellJsonLines(script, 30_000)) as { ok: boolean; error?: string }[]
  return res
}

export interface OutlookComMutationOutcome {
  ok: boolean
  error?: string
}

export async function mutateOutlookComMessages(
  account: Account,
  opts: {
    entryIds: string[]
    action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'move' | 'delete' | 'deleteDraft'
    targetRole?: Folder['role']
    targetFolderName?: string
    allowPartialFailure?: boolean
  }
): Promise<Map<string, OutlookComMutationOutcome>> {
  const outcomes = new Map<string, OutlookComMutationOutcome>()
  if (process.platform !== 'win32' || opts.entryIds.length === 0) return outcomes

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const idsB64 = toB64(JSON.stringify(opts.entryIds))
  const targetFolderB64 = toB64(opts.targetFolderName || '')

  const script = `
${PS_COMMON_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $targetEmail = From-B64 '${emailB64}'
  $targetStore = From-B64 '${storeB64}'
  $store = Find-TargetStore $ns $targetEmail $targetStore
  if ($null -eq $store) { throw 'This account is not open in Classic Outlook.' }

  $entryIds = ConvertFrom-Json (From-B64 '${idsB64}')
  $action = From-B64 '${toB64(
    ['archive', 'trash', 'read', 'unread', 'star', 'unstar', 'move', 'delete', 'deleteDraft'].includes(opts.action)
      ? opts.action
      : ''
  )}'
  $targetRole = From-B64 '${toB64(
    ['inbox', 'sent', 'drafts', 'archive', 'trash', 'junk', 'custom'].includes(opts.targetRole || '')
      ? opts.targetRole || ''
      : ''
  )}'
  $targetFolderName = From-B64 '${targetFolderB64}'

  function Find-FolderRecursive($parent, $prefix, $target, $depth) {
    if ($depth -gt 6) { return $null }
    $targetLow = $target.ToLower()
    foreach ($sub in $parent.Folders) {
      try {
        $fp = [string]$sub.FolderPath
        $nm = [string]$sub.Name
        $disp = if ($prefix) { "$prefix/$nm" } else { $nm }
        if ($fp.ToLower() -eq $targetLow -or $disp.ToLower() -eq $targetLow) {
          return $sub
        }
        $hit = Find-FolderRecursive $sub $disp $target ($depth + 1)
        if ($null -ne $hit) { return $hit }
      } catch {}
    }
    return $null
  }

  function Find-FolderByLeafName($parent, $target, $depth) {
    if ($depth -gt 6) { return $null }
    $targetLow = $target.ToLower()
    foreach ($sub in $parent.Folders) {
      try {
        if (([string]$sub.Name).ToLower() -eq $targetLow) { return $sub }
        $hit = Find-FolderByLeafName $sub $target ($depth + 1)
        if ($null -ne $hit) { return $hit }
      } catch {}
    }
    return $null
  }

  function Resolve-DestFolder {
    if ($action -eq 'archive' -or $targetRole -eq 'archive') {
      foreach ($sub in $store.GetRootFolder().Folders) {
        if ($sub.Name -match '^Archive$') { return $sub }
      }
      return $store.GetRootFolder().Folders.Add('Archive')
    }
    if ($targetRole -eq 'inbox') { return $store.GetDefaultFolder(6) }
    if ($targetRole -eq 'junk')  { return $store.GetDefaultFolder(23) }
    if ($targetRole -eq 'trash') { return $store.GetDefaultFolder(3) }
    if ($targetFolderName) {
      $rootF = $store.GetRootFolder()
      $exact = Find-FolderRecursive $rootF '' $targetFolderName 0
      if ($null -ne $exact) { return $exact }
      if (-not $targetFolderName.Contains('/') -and -not $targetFolderName.Contains('\\')) {
        return Find-FolderByLeafName $rootF $targetFolderName 0
      }
    }
    return $null
  }

  $dest = $null
  if ($action -in @('archive', 'move')) {
    $dest = Resolve-DestFolder
    if ($null -eq $dest) { throw "The folder ""$targetFolderName"" was not found in Outlook." }
  }

  $results = @{}
  foreach ($eid in $entryIds) {
    $key = [string]$eid
    # A message that was moved or deleted elsewhere has no such number any more
    try { $item = $ns.GetItemFromID($key, $store.StoreID) } catch { $results[$key] = @{ ok = $true }; continue }
    if ($null -eq $item) { $results[$key] = @{ ok = $true }; continue }
    try {
      if ($action -eq 'read') {
        $item.UnRead = $false
        $item.Save()
      } elseif ($action -eq 'unread') {
        $item.UnRead = $true
        $item.Save()
      } elseif ($action -eq 'star') {
        $item.FlagStatus = 2
        $item.Save()
      } elseif ($action -eq 'unstar') {
        $item.FlagStatus = 0
        $item.Save()
      } elseif ($action -eq 'trash') {
        # Deleting an item that is already in Deleted Items would remove it for good
        if (-not $ns.CompareEntryIDs([string]$item.Parent.EntryID, [string]$store.GetDefaultFolder(3).EntryID)) { $item.Delete() }
      } elseif ($action -eq 'delete') {
        $deletedFolder = $store.GetDefaultFolder(3)
        if ($null -ne $deletedFolder -and -not $ns.CompareEntryIDs([string]$item.Parent.EntryID, [string]$deletedFolder.EntryID)) {
          $moved = $item.Move($deletedFolder)
          if ($null -ne $moved) { $moved.Delete() }
        } else {
          $item.Delete()
        }
      } elseif ($action -eq 'deleteDraft') {
        # Only an item that is still in this store's Drafts folder is removed
        if ($ns.CompareEntryIDs([string]$item.Parent.EntryID, [string]$store.GetDefaultFolder(16).EntryID)) { $item.Delete() }
      } elseif ($action -eq 'archive' -or $action -eq 'move') {
        # Outlook refuses to move a message to the folder it is in, as the filed part of a conversation is
        if (-not $ns.CompareEntryIDs([string]$item.Parent.EntryID, [string]$dest.EntryID)) { $null = $item.Move($dest) }
      }
      $results[$key] = @{ ok = $true }
    } catch {
      $results[$key] = @{ ok = $false; error = $_.Exception.Message }
    }
  }
  ConvertTo-Json -InputObject @{ ok = $true; results = $results } -Depth 4 -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`

  const timeoutMs = Math.min(180_000, 45_000 + opts.entryIds.length * 1_000)
  const res = await runPowerShellJson<{
    ok: boolean
    error?: string
    results?: Record<string, { ok?: boolean; error?: string }>
  }>(script, timeoutMs)
  if (!res.ok) throw new Error(res.error || 'Classic Outlook did not make the change.')

  let firstError: string | undefined
  for (const eid of opts.entryIds) {
    const r = res.results?.[eid]
    const ok = r ? Boolean(r.ok) : true
    const error = r?.error
    outcomes.set(eid, ok ? { ok: true } : { ok: false, error })
    if (!ok && firstError === undefined) firstError = error || 'Classic Outlook did not make the change.'
  }
  if (firstError !== undefined && !opts.allowPartialFailure) {
    throw new Error(firstError)
  }
  return outcomes
}

// ---- Classic Outlook COM Folder CRUD ----

const PS_OUTLOOK_FOLDER_HELPERS = `
function Get-DefaultFolderEntryIds($store) {
  $ids = @{}
  foreach ($fid in @(3, 4, 5, 6, 16, 23)) {
    try {
      $df = $store.GetDefaultFolder($fid)
      if ($null -ne $df -and $df.EntryID) { $ids[[string]$df.EntryID] = $true }
    } catch {}
  }
  return $ids
}

function Find-FolderByPathOrName($parent, $prefix, $target, $depth) {
  if ($depth -gt 8) { return $null }
  $targetLow = $target.ToLower()
  foreach ($sub in $parent.Folders) {
    try {
      $fp = [string]$sub.FolderPath
      $nm = [string]$sub.Name
      $disp = if ($prefix) { "$prefix/$nm" } else { $nm }
      if ($fp.ToLower() -eq $targetLow -or $disp.ToLower() -eq $targetLow) {
        return $sub
      }
      $hit = Find-FolderByPathOrName $sub $disp $target ($depth + 1)
      if ($null -ne $hit) { return $hit }
    } catch {}
  }
  return $null
}

function Collect-DescendantFolders($folder, $outList, $depth) {
  if ($depth -gt 8) { return }
  foreach ($sub in $folder.Folders) {
    try {
      $null = $outList.Add([PSCustomObject]@{
        name = [string]$sub.Name
        path = [string]$sub.FolderPath
      })
      Collect-DescendantFolders $sub $outList ($depth + 1)
    } catch {}
  }
}
`

export async function createOutlookFolder(
  account: Account,
  name: string,
  parentPath?: string | null
): Promise<{ ok: boolean; name?: string; path?: string; parentPath?: string | null; error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Classic Outlook Desktop is only available on Windows.' }
  }
  const cleanName = name.trim()
  if (!cleanName) return { ok: false, error: 'Folder name cannot be empty.' }

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const nameB64 = toB64(cleanName)
  const parentB64 = toB64(parentPath || '')

  const script = `
${PS_COMMON_HELPERS}
${PS_OUTLOOK_FOLDER_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $store = Find-TargetStore $ns (From-B64 '${emailB64}') (From-B64 '${storeB64}')
  if ($null -eq $store) { throw 'Outlook store not found for this account.' }

  $root = $store.GetRootFolder()
  $parentSpec = From-B64 '${parentB64}'
  $parentFolder = $root
  if ($parentSpec) {
    $foundParent = Find-FolderByPathOrName $root '' $parentSpec 0
    if ($null -eq $foundParent) { throw "Parent folder not found: $parentSpec" }
    $parentFolder = $foundParent
  }

  $folderName = From-B64 '${nameB64}'
  # 0 = olFolderInbox (mail folder type)
  $created = $parentFolder.Folders.Add($folderName, 0)
  $createdPath = [string]$created.FolderPath
  $resolvedParent = if ($parentFolder.FolderPath -eq $root.FolderPath) { $null } else { [string]$parentFolder.FolderPath }

  ConvertTo-Json -InputObject @{
    ok         = $true
    name       = [string]$created.Name
    path       = $createdPath
    parentPath = $resolvedParent
  } -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`

  return runPowerShellEncodedJson<{
    ok: boolean
    name?: string
    path?: string
    parentPath?: string | null
    error?: string
  }>(script, 30_000)
}

export async function renameOutlookFolder(
  account: Account,
  folderPath: string,
  newName: string
): Promise<{
  ok: boolean
  name?: string
  path?: string
  childRenames?: { oldPath: string; newPath: string }[]
  error?: string
}> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Classic Outlook Desktop is only available on Windows.' }
  }
  const cleanName = newName.trim()
  if (!cleanName) return { ok: false, error: 'New folder name cannot be empty.' }

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const pathB64 = toB64(folderPath)
  const newNameB64 = toB64(cleanName)

  const script = `
${PS_COMMON_HELPERS}
${PS_OUTLOOK_FOLDER_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $store = Find-TargetStore $ns (From-B64 '${emailB64}') (From-B64 '${storeB64}')
  if ($null -eq $store) { throw 'Outlook store not found for this account.' }

  $root = $store.GetRootFolder()
  $targetSpec = From-B64 '${pathB64}'
  $target = Find-FolderByPathOrName $root '' $targetSpec 0
  if ($null -eq $target) { throw "Folder not found in Outlook: $targetSpec" }

  $defaultIds = Get-DefaultFolderEntryIds $store
  if ($defaultIds.ContainsKey([string]$target.EntryID)) {
    throw 'Cannot rename a default Outlook system folder.'
  }

  $oldPath = [string]$target.FolderPath
  $desc = New-Object System.Collections.ArrayList
  Collect-DescendantFolders $target $desc 0

  $nextName = From-B64 '${newNameB64}'
  $target.Name = $nextName
  $newPath = [string]$target.FolderPath

  $childRenames = New-Object System.Collections.ArrayList
  foreach ($d in $desc) {
    $op = [string]$d.path
    if ($op.ToLower().StartsWith(($oldPath + '\').ToLower())) {
      $np = $newPath + $op.Substring($oldPath.Length)
      $null = $childRenames.Add([PSCustomObject]@{ oldPath = $op; newPath = $np })
    }
  }

  ConvertTo-Json -InputObject @{
    ok           = $true
    name         = [string]$target.Name
    path         = $newPath
    childRenames = @($childRenames)
  } -Depth 4 -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`

  return runPowerShellEncodedJson<{
    ok: boolean
    name?: string
    path?: string
    childRenames?: { oldPath: string; newPath: string }[]
    error?: string
  }>(script, 30_000)
}

export async function moveOutlookFolder(
  account: Account,
  folderPath: string,
  targetParentPath: string | null
): Promise<{
  ok: boolean
  name?: string
  path?: string
  childRenames?: { oldPath: string; newPath: string }[]
  error?: string
}> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Classic Outlook Desktop is only available on Windows.' }
  }

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const pathB64 = toB64(folderPath)
  const parentB64 = toB64(targetParentPath || '')

  const script = `
${PS_COMMON_HELPERS}
${PS_OUTLOOK_FOLDER_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $store = Find-TargetStore $ns (From-B64 '${emailB64}') (From-B64 '${storeB64}')
  if ($null -eq $store) { throw 'Outlook store not found for this account.' }

  $root = $store.GetRootFolder()
  $targetSpec = From-B64 '${pathB64}'
  $target = Find-FolderByPathOrName $root '' $targetSpec 0
  if ($null -eq $target) { throw "Folder not found in Outlook: $targetSpec" }

  $defaultIds = Get-DefaultFolderEntryIds $store
  if ($defaultIds.ContainsKey([string]$target.EntryID)) {
    throw 'Cannot move a default Outlook system folder.'
  }

  $parentSpec = From-B64 '${parentB64}'
  $destParent = $root
  if ($parentSpec) {
    $destParent = Find-FolderByPathOrName $root '' $parentSpec 0
    if ($null -eq $destParent) { throw "Destination folder not found in Outlook: $parentSpec" }
  }

  if ([string]$target.EntryID -eq [string]$destParent.EntryID) {
    throw 'Cannot move a folder into itself.'
  }

  $oldPath = [string]$target.FolderPath
  $desc = New-Object System.Collections.ArrayList
  Collect-DescendantFolders $target $desc 0

  $moved = $target.MoveTo($destParent)
  $newPath = [string]$moved.FolderPath

  $childRenames = New-Object System.Collections.ArrayList
  foreach ($d in $desc) {
    $op = [string]$d.path
    if ($op.ToLower().StartsWith(($oldPath + '\\').ToLower())) {
      $np = $newPath + $op.Substring($oldPath.Length)
      $null = $childRenames.Add([PSCustomObject]@{ oldPath = $op; newPath = $np })
    }
  }

  ConvertTo-Json -InputObject @{
    ok           = $true
    name         = [string]$moved.Name
    path         = $newPath
    childRenames = @($childRenames)
  } -Depth 4 -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`

  return runPowerShellEncodedJson<{
    ok: boolean
    name?: string
    path?: string
    childRenames?: { oldPath: string; newPath: string }[]
    error?: string
  }>(script, 30_000)
}

export async function deleteOutlookFolder(
  account: Account,
  folderPath: string,
  opts?: { moveMessagesToRole?: 'archive' | 'inbox' | 'trash'; deleteChildren?: boolean }
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Classic Outlook Desktop is only available on Windows.' }
  }

  const emailB64 = toB64(account.email)
  const storeB64 = toB64(account.imapHost || account.email)
  const pathB64 = toB64(folderPath)
  const moveRole = opts?.moveMessagesToRole || ''

  const script = `
${PS_COMMON_HELPERS}
${PS_OUTLOOK_FOLDER_HELPERS}
try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $store = Find-TargetStore $ns (From-B64 '${emailB64}') (From-B64 '${storeB64}')
  if ($null -eq $store) { throw 'Outlook store not found for this account.' }

  $root = $store.GetRootFolder()
  $targetSpec = From-B64 '${pathB64}'
  $target = Find-FolderByPathOrName $root '' $targetSpec 0
  if ($null -eq $target) {
    ConvertTo-Json -InputObject @{ ok = $true } -Compress
    exit 0
  }

  $defaultIds = Get-DefaultFolderEntryIds $store
  if ($defaultIds.ContainsKey([string]$target.EntryID)) {
    throw 'Cannot delete a default Outlook system folder.'
  }

  if (${opts?.deleteChildren === false ? '$true' : '$false'} -and @($target.Folders).Count -gt 0) {
    throw 'This folder contains other folders, so it was not deleted.'
  }

  $moveRole = From-B64 '${toB64(['archive', 'inbox', 'trash'].includes(moveRole) ? moveRole : '')}'
  if ($moveRole) {
    $dest = $null
    if ($moveRole -eq 'inbox') { $dest = $store.GetDefaultFolder(6) }
    elseif ($moveRole -eq 'trash') { $dest = $store.GetDefaultFolder(3) }
    elseif ($moveRole -eq 'archive') {
      foreach ($sub in $root.Folders) {
        if ($sub.Name -match '^Archive$') { $dest = $sub; break }
      }
      if ($null -eq $dest) { $dest = $root.Folders.Add('Archive') }
    }

    # The folder that is deleted, or one inside it, cannot be where its mail is kept
    $inTarget = ([string]$target.FolderPath) + '\\'
    if ($null -eq $dest -or ([string]$dest.EntryID) -eq ([string]$target.EntryID) -or ([string]$dest.FolderPath).ToLower().StartsWith($inTarget.ToLower())) {
      $dest = $store.GetDefaultFolder(6)
    }
    function Move-AllItems($f, $d) {
      foreach ($sub in $f.Folders) { Move-AllItems $sub $d }
      $cnt = [int]$f.Items.Count
      for ($i = $cnt; $i -ge 1; $i--) {
        try { $null = $f.Items.Item($i).Move($d) } catch {}
      }
    }
    function Get-ItemCount($f) {
      $left = [int]$f.Items.Count
      foreach ($sub in $f.Folders) { $left += Get-ItemCount $sub }
      return $left
    }
    Move-AllItems $target $dest
    # Deleting the folder takes what is still in it along
    $left = Get-ItemCount $target
    if ($left -gt 0) { throw "Outlook could not move $left of its messages, so the folder was not deleted." }
  }

  $target.Delete()
  ConvertTo-Json -InputObject @{ ok = $true } -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`

  return runPowerShellEncodedJson<{ ok: boolean; error?: string }>(script, 45_000)
}
