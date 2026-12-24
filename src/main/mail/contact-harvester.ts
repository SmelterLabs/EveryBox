import { execFile } from 'child_process'
import { createGraphClient } from './microsoft-graph'
import { harvestMicrosoftContacts } from './microsoft-sync'
import { randomUUID } from 'crypto'
import { unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { createGmailClient } from './google-apis'
import { POWERSHELL_EXE } from '../security/guards'
import type { GlassmailDB } from '../db/database'
import { getGoogleOAuthClientSecret, type SecretStore } from '../security/secrets'
import type { Account } from '../../shared/types'
import { getAuthorizedGoogleClient } from './gmail-oauth'
import { createImapClient } from './imap-sync'

const execFileAsync = promisify(execFile)

export interface ContactHarvestAccountResult {
  accountId: string
  email: string
  imported: number
  error?: string
}

export interface ContactHarvestResult {
  ok: boolean
  imported: number
  totalContacts: number
  byAccount: ContactHarvestAccountResult[]
}

function parseAddressHeader(raw: string | undefined): { name: string; email: string }[] {
  if (!raw) return []
  const out: { name: string; email: string }[] = []
  // Split on commas outside quotes
  const parts: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"' && raw[i - 1] !== '\\') {
      inQuotes = !inQuotes
      cur += ch
    } else if (ch === ',' && !inQuotes) {
      parts.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur) parts.push(cur)

  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const angle = trimmed.match(/^(?:"?([^"<]*)"?\s*)?<([^>\s]+@[^>\s]+)>$/)
    if (angle) {
      out.push({ name: (angle[1] || '').trim(), email: angle[2].trim().toLowerCase() })
    } else if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed)) {
      out.push({ name: '', email: trimmed.toLowerCase() })
    }
  }
  return out
}

function toB64(str: string): string {
  return Buffer.from(str || '', 'utf8').toString('base64')
}

async function harvestGmailContacts(
  account: Account,
  db: GlassmailDB,
  secrets: SecretStore,
  maxMessages = 500
): Promise<number> {
  const settings = db.getSettings()
  const clientSecret = getGoogleOAuthClientSecret(settings, secrets)
  if (!settings.googleOAuthClientId || !clientSecret) {
    throw new Error('Google OAuth client not configured.')
  }
  const auth = getAuthorizedGoogleClient(account.id, settings.googleOAuthClientId, clientSecret, secrets)
  if (!auth) throw new Error('Gmail authorization missing or expired.')

  const gmail = createGmailClient(auth)
  const messageIds: string[] = []
  let pageToken: string | undefined
  while (messageIds.length < maxMessages) {
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      labelIds: ['SENT'],
      maxResults: Math.min(100, maxMessages - messageIds.length),
      pageToken
    })
    for (const m of listRes.data.messages || []) {
      if (m.id) messageIds.push(m.id)
    }
    pageToken = listRes.data.nextPageToken || undefined
    if (!pageToken) break
  }

  const ownEmail = account.email.toLowerCase()
  const seenEmails = new Set<string>()
  const batchSize = 15

  for (let i = 0; i < messageIds.length; i += batchSize) {
    const slice = messageIds.slice(i, i + batchSize)
    const results = await Promise.allSettled(
      slice.map((id) =>
        gmail.users.messages.get({
          userId: 'me',
          id,
          format: 'metadata',
          metadataHeaders: ['To', 'Cc', 'Bcc', 'Date']
        })
      )
    )
    for (const r of results) {
      if (r.status !== 'fulfilled') continue
      const data = r.value.data
      const headers = data.payload?.headers || []
      const dateMs = Number(data.internalDate) || Date.now()
      for (const hName of ['To', 'Cc', 'Bcc']) {
        const val = headers.find((h) => h.name?.toLowerCase() === hName.toLowerCase())?.value
        for (const addr of parseAddressHeader(val || undefined)) {
          if (addr.email === ownEmail) continue
          db.upsertContact(addr.email, addr.name, 'sent', dateMs, 'gmail-sent', account.id)
          seenEmails.add(addr.email)
        }
      }
    }
  }
  return seenEmails.size
}

async function harvestOutlookContacts(
  account: Account,
  db: GlassmailDB,
  maxSent = 500
): Promise<number> {
  if (process.platform !== 'win32') return 0
  const emailB64 = toB64(account.email || '')
  const storeB64 = toB64(account.imapHost || account.name || '')
  const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

function From-B64([string]$b64) {
  if (-not $b64) { return '' }
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
}

function Get-OutlookApp {
  try {
    return [System.Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
  } catch {
    return New-Object -ComObject Outlook.Application
  }
}

function Resolve-Smtp($recip) {
  try {
    $addr = [string]$recip.Address
    if ($addr -and $addr.Contains('@') -and -not $addr.StartsWith('/')) { return $addr }
    $pa = $recip.PropertyAccessor
    $smtp = [string]$pa.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001E')
    if ($smtp -and $smtp.Contains('@')) { return $smtp }
  } catch {}
  try {
    $ae = $recip.AddressEntry
    if ($ae) {
      $exUser = $ae.GetExchangeUser()
      if ($exUser -and $exUser.PrimarySmtpAddress) { return [string]$exUser.PrimarySmtpAddress }
    }
  } catch {}
  return ''
}

try {
  $outlook = Get-OutlookApp
  $ns = $outlook.GetNamespace('MAPI')
  $targetEmail = (From-B64 '${emailB64}').ToLower()
  $targetStore = (From-B64 '${storeB64}').ToLower()

  $store = $null
  foreach ($st in $ns.Stores) {
    try {
      $dn = ([string]$st.DisplayName).ToLower()
      if ($targetStore -and $dn -eq $targetStore) { $store = $st; break }
      if ($targetEmail -and $dn -eq $targetEmail) { $store = $st; break }
    } catch {}
  }
  if ($null -eq $store) {
    foreach ($acc in $ns.Accounts) {
      try {
        if (([string]$acc.SmtpAddress).ToLower() -eq $targetEmail) {
          $store = $acc.DeliveryStore
          break
        }
      } catch {}
    }
  }
  if ($null -eq $store) {
    Write-Output '{"contacts":[]}'
    exit 0
  }

  $results = New-Object System.Collections.Generic.List[object]

  # 1. Outlook Contacts folder (olFolderContacts = 10)
  try {
    $contactsFolder = $store.GetDefaultFolder(10)
    $cCount = 0
    foreach ($item in $contactsFolder.Items) {
      if ($cCount -ge 1500) { break }
      $cCount++
      try {
        $fullName = [string]$item.FullName
        foreach ($e in @([string]$item.Email1Address, [string]$item.Email2Address, [string]$item.Email3Address)) {
          if ($e -and $e.Contains('@') -and -not $e.StartsWith('/')) {
            $results.Add(@{ email = $e.Trim(); name = $fullName.Trim(); kind = 'sent'; dateMs = 0 })
          }
        }
      } catch {}
    }
  } catch {}

  # 2. Suggested Contacts folder (if present)
  try {
    $root = $store.GetRootFolder()
    foreach ($f in $root.Folders) {
      if ([string]$f.Name -match 'Suggested Contacts') {
        $sc = 0
        foreach ($item in $f.Items) {
          if ($sc -ge 1000) { break }
          $sc++
          try {
            $fullName = [string]$item.FullName
            $e = [string]$item.Email1Address
            if ($e -and $e.Contains('@') -and -not $e.StartsWith('/')) {
              $results.Add(@{ email = $e.Trim(); name = $fullName.Trim(); kind = 'sent'; dateMs = 0 })
            }
          } catch {}
        }
      }
    }
  } catch {}

  # 3. Sent Items recipients (olFolderSentMail = 5)
  try {
    $sentFolder = $store.GetDefaultFolder(5)
    $items = $sentFolder.Items
    try { $items.Sort('[SentOn]', $true) } catch {}
    $limit = [Math]::Min(${maxSent}, [int]$items.Count)
    for ($i = 1; $i -le $limit; $i++) {
      try {
        $mail = $items.Item($i)
        if ($null -eq $mail) { continue }
        $ms = 0
        try {
          $dt = [DateTime]$mail.SentOn
          $ms = [long]([DateTimeOffset]$dt).ToUnixTimeMilliseconds()
        } catch {}
        foreach ($recip in $mail.Recipients) {
          $smtp = Resolve-Smtp $recip
          if ($smtp -and $smtp.Contains('@')) {
            $rName = ''
            try { $rName = [string]$recip.Name } catch {}
            $results.Add(@{ email = $smtp.Trim(); name = $rName.Trim(); kind = 'sent'; dateMs = $ms })
          }
        }
      } catch {}
    }
  } catch {}

  ConvertTo-Json -InputObject @{ contacts = $results } -Depth 4 -Compress
} catch {
  ConvertTo-Json -InputObject @{ contacts = @(); error = $_.Exception.Message } -Compress
}
`
  const scriptPath = join(tmpdir(), `everybox-contacts-${randomUUID()}.ps1`)
  writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8')
  try {
    const { stdout } = await execFileAsync(
      // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to Windows PowerShell, not user input
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true, timeout: 90_000, maxBuffer: 32 * 1024 * 1024 }
    )
    const parsed = JSON.parse(stdout.trim() || '{"contacts":[]}') as {
      contacts?: { email: string; name?: string; kind?: 'sent' | 'received'; dateMs?: number }[]
      error?: string
    }
    if (parsed.error && (!parsed.contacts || parsed.contacts.length === 0)) {
      throw new Error(parsed.error)
    }
    const ownEmail = account.email.toLowerCase()
    const seen = new Set<string>()
    for (const c of parsed.contacts || []) {
      const email = (c.email || '').trim().toLowerCase()
      if (!email || email === ownEmail) continue
      db.upsertContact(email, c.name || '', 'sent', Number(c.dateMs) || Date.now(), 'outlook', account.id)
      seen.add(email)
    }
    return seen.size
  } finally {
    try {
      unlinkSync(scriptPath)
    } catch {
      // ignore cleanup error
    }
  }
}

async function harvestImapContacts(
  account: Account,
  db: GlassmailDB,
  secrets: SecretStore,
  maxSent = 500
): Promise<number> {
  const pass = secrets.get(`imap_pass:${account.id}`)
  if (!pass || !account.imapHost) {
    throw new Error('IMAP credentials not configured.')
  }
  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass
  })
  const ownEmail = account.email.toLowerCase()
  const seen = new Set<string>()
  try {
    await client.connect()
    const boxes = await client.list()
    const sentBox =
      boxes.find((b) => b.specialUse === '\\Sent') ||
      boxes.find((b) => /(^|[/.])sent( items| mail| messages)?$/i.test(b.path))
    if (!sentBox) return 0

    const lock = await client.getMailboxLock(sentBox.path, { readOnly: true })
    try {
      const total = client.mailbox ? client.mailbox.exists : 0
      if (total <= 0) return 0
      const startSeq = Math.max(1, total - maxSent + 1)
      for await (const msg of client.fetch(`${startSeq}:*`, { envelope: true })) {
        const env = msg.envelope
        if (!env) continue
        const dateMs = env.date ? new Date(env.date).getTime() : Date.now()
        for (const list of [env.to, env.cc, env.bcc]) {
          for (const addr of list || []) {
            const email = (addr.address || '').trim().toLowerCase()
            if (!email || email === ownEmail) continue
            db.upsertContact(email, addr.name || '', 'sent', dateMs, 'imap-sent', account.id)
            seen.add(email)
          }
        }
      }
    } finally {
      lock.release()
    }
  } finally {
    await client.logout().catch(() => {})
  }
  return seen.size
}

export async function harvestContactsForAccount(
  account: Account,
  db: GlassmailDB,
  secrets: SecretStore
): Promise<ContactHarvestAccountResult> {
  try {
    let imported = 0
    if (account.provider === 'gmail') {
      imported = await harvestGmailContacts(account, db, secrets, 500)
    } else if (account.provider === 'outlook-local') {
      imported = await harvestOutlookContacts(account, db, 500)
    } else if (account.provider === 'imap') {
      imported = await harvestImapContacts(account, db, secrets, 500)
    } else if (account.provider === 'microsoft') {
      imported = await harvestMicrosoftContacts(account, createGraphClient(account.id, secrets), db, 500)
    }
    return { accountId: account.id, email: account.email, imported }
  } catch (err) {
    return {
      accountId: account.id,
      email: account.email,
      imported: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function harvestContacts(
  db: GlassmailDB,
  secrets: SecretStore,
  accountId?: string
): Promise<ContactHarvestResult> {
  // Always ensure local synced messages are indexed first
  db.backfillContactsFromMessages(true)

  const targets = db
    .listAccounts()
    .filter((a) => !a.isDemo && a.isEnabled && (!accountId || a.id === accountId))

  const byAccount: ContactHarvestAccountResult[] = []
  let imported = 0

  for (const acc of targets) {
    const res = await harvestContactsForAccount(acc, db, secrets)
    byAccount.push(res)
    imported += res.imported
  }

  return {
    ok: byAccount.some((r) => !r.error) || targets.length === 0,
    imported,
    totalContacts: db.getContactCount(),
    byAccount
  }
}
