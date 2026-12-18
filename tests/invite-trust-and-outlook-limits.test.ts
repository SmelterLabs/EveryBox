import { EventEmitter } from 'events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarInvite, Message } from '../src/shared/types'

// spawn is either a scripted stand-in (fake.child) or real Windows PowerShell, optionally with Outlook
// replaced by stand-in objects (fake.outlook), so the real scripts run without Outlook.
const fake = vi.hoisted(() => ({ child: null as null | (() => unknown), outlook: '' }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: object) => {
      if (fake.child) return fake.child()
      const scriptPath = args[args.length - 1]
      if (fake.outlook) {
        const text = readFileSync(scriptPath, 'utf8')
        // Never let a test reach the real Outlook
        if (!text.includes('$outlook = Get-OutlookApp')) throw new Error('script no longer opens Outlook where expected')
        writeFileSync(scriptPath, text.replace('$outlook = Get-OutlookApp', fake.outlook), 'utf8')
      }
      return actual.spawn(cmd, args, opts as never)
    }
  }
})

const insert = vi.fn(async (_params: unknown) => ({ data: { id: 'created-1', htmlLink: 'https://calendar.example.com/e' } }))
vi.mock('../src/main/mail/google-apis', () => ({ createCalendarClient: () => ({ events: { insert } }) }))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/security/secrets', () => ({ getGoogleOAuthClientSecret: () => 'client-secret' }))

let mobileFeeds: Array<{ id: string; name: string; url: string; color: string }> = []
const nativeGet = vi.fn()
vi.mock('expo-auth-session', () => ({ refreshAsync: async () => undefined }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async () => null,
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
  httpsGetWithoutRedirects: (...args: unknown[]) => nativeGet(...args)
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  listAccounts: () => [],
  listCalendarFeeds: () => mobileFeeds,
  upsertCalendarEvents: () => undefined,
  pruneCalendarEvents: () => undefined,
  upsertCalendarFeed: () => undefined
}))

const { syncAllCalendars: syncAllPhoneCalendars } = await import('../apps/mobile/src/sync/calendarSync')
const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')
const { runPowerShellJsonLines, PS_JSON_LINE_HELPERS, syncOutlookComAccount, removeOutlookCancelledMeeting, respondOutlookMeeting } = await import('../src/main/mail/outlook-com-sync')
const { importOutlookCalendar } = await import('../src/main/calendar/outlook-import')

let dir: string
let db: InstanceType<typeof GlassmailDB>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-invites-'))
  db = new GlassmailDB(dir)
  insert.mockClear()
  fake.child = null
  fake.outlook = ''
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

const START = Date.parse('2026-12-07T16:00:00Z')

const account = (over: Partial<Account> = {}): Account => ({
  id: 'acc-1',
  provider: 'gmail',
  name: 'Me',
  email: 'me@example.com',
  color: '#000000',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle',
  ...over
})

const invite = (over: Partial<CalendarInvite> = {}): CalendarInvite => ({
  uid: 'invite-uid@example.invalid',
  summary: 'Weekly sync',
  description: 'Agenda',
  location: 'Room 1',
  meetingUrl: 'https://meet.example.com/abc-defg-hij',
  startIso: new Date(START).toISOString(),
  endIso: new Date(START + 30 * 60_000).toISOString(),
  organizerEmail: 'boss@example.com',
  organizerName: 'Boss',
  attendees: [
    { email: 'colleague1@example.invalid' },
    { email: 'colleague2@example.invalid' }
  ],
  rawIcs: '',
  ...over
})

const storeInviteMessage = (inv: CalendarInvite, fromEmail = 'boss@example.com', senderVerified = false): Message => {
  const msg = {
    id: 'acc-1|msg-1',
    accountId: 'acc-1',
    threadId: 'acc-1|thread-1',
    remoteId: 'msg-1',
    from: { name: 'Sender', email: fromEmail },
    to: [{ name: 'Me', email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Invitation: Weekly sync',
    snippet: 'Invitation',
    bodyText: 'Invitation',
    bodyHtml: '',
    date: START - 86_400_000,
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
    senderVerified,
    calendarInvite: inv
  } as Message
  db.upsertMessageAndThread(msg, 'thread-1')
  return msg
}

const storeCalendarEvent = (over: { remoteId?: string; organizerEmail?: string; meetingUrl?: string } = {}) =>
  db.upsertCalendarEvent({
    id: 'acc-1|gcal|primary|real-event',
    accountId: 'acc-1',
    calendarId: 'primary',
    calendarName: 'Me',
    remoteId: over.remoteId ?? 'real-event',
    title: 'Weekly sync',
    description: 'Real agenda',
    location: 'Real room',
    meetingUrl: over.meetingUrl ?? 'https://meet.example.com/abc-defg-hij',
    organizer: { name: 'Real Boss', email: over.organizerEmail ?? 'boss@example.com' },
    startAt: START,
    endAt: START + 30 * 60_000,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'google',
    readOnly: false
  })

const shownInvite = () => db.getThreadDetail('acc-1|thread-1')!.messages[0].calendarInvite!

describe('adding a received invite to the calendar', () => {
  it('creates the Google event with no guests and no notifications', async () => {
    db.upsertAccount(account())
    storeInviteMessage(invite())
    const manager = new CalendarManager(db, {} as never)

    const res = await manager.addInvite('acc-1|thread-1', 'acc-1|msg-1')

    expect(res.ok).toBe(true)
    expect(insert).toHaveBeenCalledTimes(1)
    const params = insert.mock.calls[0][0] as { sendUpdates?: string; requestBody: { attendees: unknown[]; summary: string } }
    expect(params.sendUpdates).toBe('none')
    expect(params.requestBody.attendees).toEqual([])
    expect(params.requestBody.summary).toBe('Weekly sync')
    const stored = db.getCalendarEventById(res.id!)!
    expect(stored.attendees).toEqual([])
  })

  it('does nothing for a message that has no invite', async () => {
    db.upsertAccount(account())
    storeInviteMessage(undefined as unknown as CalendarInvite)
    const res = await new CalendarManager(db, {} as never).addInvite('acc-1|thread-1', 'acc-1|msg-1')
    expect(res.ok).toBe(false)
    expect(insert).not.toHaveBeenCalled()
  })

  it('leaves the calendar alone when the meeting was not cancelled', async () => {
    db.upsertAccount(account({ provider: 'imap' }))
    const manager = new CalendarManager(db, {} as never)
    const kept = (await manager.createEvent({
      accountId: 'acc-1',
      title: 'Weekly sync',
      startAt: START,
      endAt: START + 30 * 60_000,
      allDay: false
    })).id!
    storeInviteMessage(invite({ organizerEmail: 'me@example.com' }))
    expect(shownInvite().calendarEventId).toBe(kept)
    expect((await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-1')).ok).toBe(false)
    expect(db.getCalendarEventById(kept)).not.toBeNull()
  })

  it('removes the calendar event of a meeting the organizer cancelled', async () => {
    db.upsertAccount(account({ provider: 'imap' }))
    const manager = new CalendarManager(db, {} as never)
    const eventId = (await manager.createEvent({
      accountId: 'acc-1',
      title: 'Weekly sync',
      startAt: START,
      endAt: START + 30 * 60_000,
      allDay: false
    })).id!
    storeInviteMessage(
      invite({ method: 'CANCEL', status: 'CANCELLED', organizerEmail: 'me@example.com', meetingUrl: undefined }),
      'me@example.com',
      true
    )

    expect(shownInvite().calendarEventId).toBe(eventId)
    expect(await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-1')).toEqual({ ok: true })
    expect(db.getCalendarEventById(eventId)).toBeNull()
  })

  it('still sends the guests the person typed in the event editor, without Google emailing them', async () => {
    db.upsertAccount(account())
    const res = await new CalendarManager(db, {} as never).createEvent({
      accountId: 'acc-1',
      title: 'Planning',
      startAt: START,
      endAt: START + 3_600_000,
      allDay: false,
      attendees: ['guest@example.invalid']
    })
    expect(res.ok).toBe(true)
    const params = insert.mock.calls[0][0] as { sendUpdates?: string; requestBody: { attendees: unknown[] } }
    expect(params.requestBody.attendees).toEqual([{ email: 'guest@example.invalid' }])
    expect(params.sendUpdates).toBe('none')
  })
})

describe('invite card matched to a calendar event', () => {
  it("shows the calendar's link, location and organizer when the event matches by id", () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ location: 'Somewhere else' }))
    const inv = shownInvite()
    expect(inv.calendarEventId).toBe('acc-1|gcal|primary|real-event')
    expect(inv.calendarMismatch).toBeUndefined()
    expect(inv.meetingUrl).toBe('https://meet.example.com/abc-defg-hij')
    expect(inv.location).toBe('Real room')
    expect(inv.organizerName).toBe('Real Boss')
  })

  it("never shows the email's own link and flags it when it differs from the calendar's", () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ meetingUrl: 'https://login.example.invalid/join', organizerEmail: 'boss@example.com' }))
    const inv = shownInvite()
    expect(inv.meetingUrl).toBe('https://meet.example.com/abc-defg-hij')
    expect(inv.calendarEventId).toBeTruthy()
    expect(inv.calendarMismatch).toBe(true)
  })

  it('flags an invite whose organizer differs from the calendar event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ organizerEmail: 'someone@example.invalid', organizerName: 'Someone' }), 'someone@example.invalid')
    const inv = shownInvite()
    expect(inv.calendarMismatch).toBe(true)
    expect(inv.organizerEmail).toBe('boss@example.com')
    expect(inv.organizerName).toBe('Real Boss')
  })

  it('does not match on title and time alone when neither the sender nor the organizer is the event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent()
    storeInviteMessage(
      invite({ uid: 'other-uid@example.invalid', organizerEmail: 'outsider@example.invalid', meetingUrl: 'https://login.example.invalid/join' }),
      'outsider@example.invalid'
    )
    const inv = shownInvite()
    expect(inv.calendarEventId).toBeUndefined()
    expect(inv.meetingUrl).toBe('https://login.example.invalid/join')
  })

  it('matches on title and time when the sender is the event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent()
    storeInviteMessage(invite({ uid: 'other-uid@example.invalid', organizerEmail: undefined }), 'Boss@Example.com')
    const inv = shownInvite()
    expect(inv.calendarEventId).toBe('acc-1|gcal|primary|real-event')
    expect(inv.calendarMismatch).toBeUndefined()
  })
})

// A stand-in PowerShell process that writes the given chunks to stdout, then exits with `code`
// (or never exits when code is null, until it is killed).
const scriptedChild = (chunks: string[], code: number | null = 0) => () => {
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    exitCode: null as number | null,
    kill: () => {
      stdout.end()
      setImmediate(() => child.emit('close', null))
      return true
    }
  })
  setImmediate(async () => {
    for (const chunk of chunks) {
      if (!stdout.write(chunk)) await new Promise((resolve) => stdout.once('drain', resolve))
    }
    if (code === null) return
    stdout.end()
    child.exitCode = code
    child.emit('close', code)
  })
  return child
}

describe('reading Classic Outlook output line by line', () => {
  it('parses each JSON line as it arrives, across chunk boundaries, and ignores stray host output', async () => {
    fake.child = scriptedChild([
      '\uFEFF{"folder":{"name":"Inbox"}}\r\n{"message":{"subject":"it\\u0027s ',
      'here \\u003c3"}}\r\nWARNING: stray host text\r\n',
      '{"message":{"subject":"second"}}'
    ])
    expect(await runPowerShellJsonLines('# script', 5_000)).toEqual([
      { folder: { name: 'Inbox' } },
      { message: { subject: "it's here <3" } },
      { message: { subject: 'second' } }
    ])
  })

  it('reads output far larger than 64 MiB without a whole-output limit', async () => {
    // Each line is one escape-heavy message of about 1 MB, the most the script lets one message take
    const line = `{"message":{"bodyHtml":"${'\\u0027'.repeat(170_000)}"}}\r\n`
    fake.child = scriptedChild(Array.from({ length: 70 }, () => line))
    const records = (await runPowerShellJsonLines('# script', 60_000)) as { message: { bodyHtml: string } }[]
    expect(records).toHaveLength(70)
    expect(records[69].message.bodyHtml).toBe("'".repeat(170_000))
  }, 60_000)

  it('fails when the script exits with an error or does not finish in time', async () => {
    fake.child = scriptedChild(['{"ok":true}\r\n'], 1)
    await expect(runPowerShellJsonLines('# script', 5_000)).rejects.toThrow(/code 1/)
    fake.child = scriptedChild(['{"ok":true}\r\n'], null)
    await expect(runPowerShellJsonLines('# script', 50)).rejects.toThrow(/did not finish/)
  })
})

// Six bytes per escaped character: Windows PowerShell writes ' < > & as \u00XX
const escapedJsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s).replace(/['<>&]/g, '\\u0000'), 'utf8')

describe.runIf(process.platform === 'win32')('Classic Outlook field limits in Windows PowerShell', () => {
  it('limits fields by their escaped UTF-8 size and leaves normal text alone', async () => {
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      PS_JSON_LINE_HELPERS,
      "Write-JsonLine @{ value = (Limit-JsonBytes (\"'\" * 200000) 524288) }",
      "Write-JsonLine @{ value = (Limit-JsonBytes ('<a href=\"x\">&</a>' * 20000) 65536) }",
      'Write-JsonLine @{ value = (Limit-JsonBytes ([string][char]0x6F22 * 50000) 98304) }',
      "Write-JsonLine @{ value = (Limit-JsonBytes 'Quarterly review & plan' 8192) }"
    ].join('\r\n')
    const [quotes, markup, wide, normal] = ((await runPowerShellJsonLines(script, 60_000)) as { value: string }[]).map((r) => r.value)
    for (const [value, cap] of [[quotes, 524288], [markup, 65536], [wide, 98304]] as const) {
      expect(escapedJsonBytes(value)).toBeLessThanOrEqual(cap)
      expect(escapedJsonBytes(value)).toBeGreaterThan(cap * 0.9)
    }
    expect(quotes).toBe("'".repeat(quotes.length))
    expect(wide).toBe('\u6F22'.repeat(wide.length))
    expect(normal).toBe('Quarterly review & plan')
  }, 60_000)

  it('stores every message of a mail sync when some are huge or crowded', async () => {
    fake.outlook = [
      "$wordHtml = '<p>' + ('a' * 250000) + '</p>'",
      "$big = \"'\" * 600000",
      "function New-Rcpt($name) { New-Object psobject -Property @{ Name = $name; Address = 'person@example.invalid'; Type = 1 } }",
      'function New-Mail($n, $subject, $html, $rcpts) {',
      "  New-Object psobject -Property @{ Class = 43; EntryID = \"entry-$n\"; ReceivedTime = (Get-Date).AddMinutes(-$n); FlagStatus = 0; UnRead = $true; ConversationID = \"conv-$n\"; SenderEmailType = 'SMTP'; SenderEmailAddress = 'sender@example.invalid'; SenderName = 'Sender'; Subject = $subject; Body = 'Plain body'; HTMLBody = $html; Recipients = @($rcpts); Attachments = (New-Object psobject -Property @{ Count = 0 }) }",
      '}',
      "$crowd = @(1..2200 | ForEach-Object { New-Rcpt (\"'\" * 400) })",
      "$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\me@example.com\\Inbox'; UnReadItemCount = 6; Folders = @(); Items = @(",
      "  (New-Mail 1 'Normal' '<p>Hello & welcome</p>' @(New-Rcpt 'Pat')), (New-Mail 2 'Word HTML' $wordHtml @()), (New-Mail 3 'Big 1' $big @()), (New-Mail 4 'Big 2' $big @()),",
      "  (New-Mail 5 (\"'\" * 50000) '<p>x</p>' @()), (New-Mail 6 'Crowded' '<p>y</p>' $crowd)",
      ') }',
      '$store = New-Object psobject',
      '$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }',
      '$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }',
      "$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'me@example.com'; DeliveryStore = $store }); Stores = @() }",
      '$outlook = New-Object psobject',
      '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
    ].join('\r\n')
    const acc = account({ provider: 'outlook-local' })
    db.upsertAccount(acc)

    expect(await syncOutlookComAccount(acc, db)).toEqual({ synced: 6 })

    const message = (n: number) => db.getThreadDetail(`acc-1|conv-${n}`)!.messages[0]
    expect(message(1).subject).toBe('Normal')
    expect(message(1).bodyHtml).toContain('Hello')
    expect(message(1).to).toEqual([{ name: 'Pat', email: 'person@example.invalid' }])
    // A 250 KB Word-HTML body is preserved in full without mid-tag truncation
    expect(message(2).bodyHtml.length).toBeGreaterThan(250_000)
    expect(message(2).bodyHtml.endsWith('</p>')).toBe(true)
    for (const n of [3, 4]) {
      expect(message(n).bodyHtml.length).toBeGreaterThan(450_000)
      expect(escapedJsonBytes(message(n).bodyHtml)).toBeLessThanOrEqual(3_145_728)
    }
    expect(escapedJsonBytes(message(5).subject)).toBeLessThanOrEqual(8192)
    expect(message(5).subject.length).toBeGreaterThan(1_200)
    expect(message(6).subject).toBe('Crowded')
    expect(message(6).bodyText).toContain('too large')
    expect(message(6).to).toEqual([])
  }, 120_000)

  it('keeps Focused mail that sits behind more hidden Other mail than one sync reads', async () => {
    fake.outlook = [
      'function New-Mail($n, $other) {',
      "  $m = New-Object psobject -Property @{ Class = 43; EntryID = \"entry-$n\"; ReceivedTime = (Get-Date).AddMinutes(-$n); FlagStatus = 0; UnRead = $true; ConversationID = \"conv-$n\"; SenderEmailType = 'SMTP'; SenderEmailAddress = 'sender@example.invalid'; SenderName = 'Sender'; Subject = \"Mail $n\"; Body = 'Plain body'; HTMLBody = '<p>x</p>'; Recipients = @(); Attachments = (New-Object psobject -Property @{ Count = 0 }) }",
      '  $pa = New-Object psobject -Property @{ Other = $other }',
      "  $pa | Add-Member -MemberType ScriptMethod -Name GetProperty -Value { param($tag) if ($tag -like '*0x12130003') { [int]$this.Other } else { throw 'none' } }",
      '  $m | Add-Member -NotePropertyName PropertyAccessor -NotePropertyValue $pa -PassThru',
      '}',
      "$script:inbox = New-Object psobject -Property @{ Name = 'Inbox'; FolderPath = '\\\\me@example.com\\Inbox'; UnReadItemCount = 92; Folders = @(); Items = @(",
      '  @(1..90 | ForEach-Object { New-Mail $_ 1 }) + @(New-Mail 91 0) + @(New-Mail 92 0)',
      ') }',
      '$store = New-Object psobject',
      '$store | Add-Member -MemberType ScriptMethod -Name GetDefaultFolder -Value { param($id) if ($id -eq 6) { $script:inbox } else { $null } }',
      '$store | Add-Member -MemberType ScriptMethod -Name GetRootFolder -Value { New-Object psobject -Property @{ Folders = @() } }',
      "$script:fakeNs = New-Object psobject -Property @{ Accounts = @(New-Object psobject -Property @{ SmtpAddress = 'me@example.com'; DeliveryStore = $store }); Stores = @() }",
      '$outlook = New-Object psobject',
      '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
    ].join('\r\n')
    const acc = account({ provider: 'outlook-local', outlookFocusedMode: 'focused-only' })
    db.upsertAccount(acc)

    expect(await syncOutlookComAccount(acc, db)).toEqual({ synced: 2 })
    expect(db.getThreadDetail('acc-1|conv-91')!.messages[0].subject).toBe('Mail 91')
    expect(db.getThreadDetail('acc-1|conv-92')!.messages[0].subject).toBe('Mail 92')
    expect(db.getThreadDetail('acc-1|conv-1')).toBeNull()
  }, 120_000)

  it('deletes the Outlook appointment for a cancellation notice and refuses any other email', async () => {
    const fakeOutlook = (cls: number) =>
      [
        "$script:appt = New-Object psobject -Property @{ MeetingStatus = 7 }",
        "$script:appt | Add-Member -MemberType ScriptMethod -Name Delete -Value { Set-Content -LiteralPath $env:EVERYBOX_TEST_MARK -Value 'deleted' }",
        `$script:item = New-Object psobject -Property @{ Class = ${cls} }`,
        '$script:item | Add-Member -MemberType ScriptMethod -Name GetAssociatedAppointment -Value { param($add) $script:appt }',
        '$script:fakeNs = New-Object psobject',
        '$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($id) $script:item }',
        '$outlook = New-Object psobject',
        '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
      ].join('\r\n')
    const mark = join(dir, 'appointment-deleted.txt')
    process.env.EVERYBOX_TEST_MARK = mark

    fake.outlook = fakeOutlook(43)
    expect((await removeOutlookCancelledMeeting('entry-1')).ok).toBe(false)
    expect(existsSync(mark)).toBe(false)

    fake.outlook = fakeOutlook(54)
    expect(await removeOutlookCancelledMeeting('entry-1')).toEqual({ ok: true })
    expect(existsSync(mark)).toBe(true)
    delete process.env.EVERYBOX_TEST_MARK
  }, 60_000)

  it('removes a request that drops the user only when the organizer sent it and it no longer lists them', async () => {
    const fakeOutlook = (sender: string, recipients: string[]) =>
      [
        "$script:org = New-Object psobject -Property @{ Address = 'host@example.invalid' }",
        "$script:org | Add-Member -MemberType ScriptMethod -Name GetExchangeUser -Value { $null }",
        "$script:appt = New-Object psobject -Property @{ MeetingStatus = 3 }",
        "$script:appt | Add-Member -MemberType ScriptMethod -Name GetOrganizer -Value { $script:org }",
        "$script:appt | Add-Member -MemberType ScriptMethod -Name Delete -Value { Set-Content -LiteralPath $env:EVERYBOX_TEST_MARK -Value 'deleted' }",
        `$script:recips = @(${recipients.map((r) => `(New-Object psobject -Property @{ Address = '${r}' })`).join(', ')})`,
        `$script:item = New-Object psobject -Property @{ Class = 53; SenderEmailAddress = '${sender}'; Recipients = $script:recips }`,
        '$script:item | Add-Member -MemberType ScriptMethod -Name GetAssociatedAppointment -Value { param($add) $script:appt }',
        '$script:fakeNs = New-Object psobject',
        '$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($id) $script:item }',
        '$outlook = New-Object psobject',
        '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
      ].join('\r\n')
    const mark = join(dir, 'removed.txt')
    process.env.EVERYBOX_TEST_MARK = mark

    // Still listed, or forwarded by someone who is not the organizer: left alone
    fake.outlook = fakeOutlook('host@example.invalid', ['me@example.invalid', 'other@example.invalid'])
    expect((await removeOutlookCancelledMeeting('entry-1', 'me@example.invalid')).ok).toBe(false)
    fake.outlook = fakeOutlook('teammate@example.invalid', ['other@example.invalid'])
    expect((await removeOutlookCancelledMeeting('entry-1', 'me@example.invalid')).ok).toBe(false)
    expect(existsSync(mark)).toBe(false)

    fake.outlook = fakeOutlook('Host@Example.invalid', ['other@example.invalid'])
    expect(await removeOutlookCancelledMeeting('entry-1', 'me@example.invalid')).toEqual({ ok: true })
    expect(existsSync(mark)).toBe(true)
    delete process.env.EVERYBOX_TEST_MARK
  }, 60_000)

  it('answers a meeting request through Outlook, sends the response, and refuses any other email', async () => {
    const fakeOutlook = (cls: number, meetingStatus = 3) =>
      [
        `$script:appt = New-Object psobject -Property @{ MeetingStatus = ${meetingStatus} }`,
        "$script:appt | Add-Member -MemberType ScriptMethod -Name Delete -Value { Add-Content -LiteralPath $env:EVERYBOX_TEST_MARK -Value 'deleted' }",
        "$script:appt | Add-Member -MemberType ScriptMethod -Name Respond -Value { param($code, $noUi) $r = New-Object psobject -Property @{ Code = $code; NoUi = $noUi }; $r | Add-Member -MemberType ScriptMethod -Name Send -Value { Add-Content -LiteralPath $env:EVERYBOX_TEST_MARK -Value \"sent $($this.Code) $($this.NoUi)\" }; $r }",
        `$script:item = New-Object psobject -Property @{ Class = ${cls} }`,
        '$script:item | Add-Member -MemberType ScriptMethod -Name GetAssociatedAppointment -Value { param($add) $script:appt }',
        '$script:fakeNs = New-Object psobject',
        '$script:fakeNs | Add-Member -MemberType ScriptMethod -Name GetItemFromID -Value { param($id) $script:item }',
        '$outlook = New-Object psobject',
        '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
      ].join('\r\n')
    const mark = join(dir, 'responses.txt')
    process.env.EVERYBOX_TEST_MARK = mark
    const marks = () => (existsSync(mark) ? readFileSync(mark, 'utf8').trim().split(/\r?\n/) : [])

    fake.outlook = fakeOutlook(54)
    expect((await respondOutlookMeeting('entry-1', 'accepted')).ok).toBe(false)
    fake.outlook = fakeOutlook(53, 7)
    expect((await respondOutlookMeeting('entry-1', 'accepted')).ok).toBe(false)
    expect(marks()).toEqual([])

    fake.outlook = fakeOutlook(53)
    expect(await respondOutlookMeeting('entry-1', 'tentative')).toEqual({ ok: true })
    expect(marks()).toEqual(['sent 2 True'])
    expect(await respondOutlookMeeting('entry-1', 'declined')).toEqual({ ok: true })
    // A declined meeting leaves the calendar
    expect(marks()).toEqual(['sent 2 True', 'sent 4 True', 'deleted'])
    delete process.env.EVERYBOX_TEST_MARK
  }, 60_000)

  it('imports a calendar whose recurring series is long and escape-heavy', async () => {
    fake.outlook = [
      "function New-Appt($uid, $subject, $location, $body, $start) { New-Object psobject -Property @{ GlobalAppointmentID = $uid; Subject = $subject; Location = $location; Body = $body; Start = $start; End = $start.AddHours(1); AllDayEvent = $false; Organizer = 'Organizer'; Recipients = @(); RequiredAttendees = ''; OptionalAttendees = ''; MeetingStatus = 1; BusyStatus = 2; ResponseStatus = 0 } }",
      "$script:occ = @(0..199 | ForEach-Object { New-Appt 'series-1' 'Daily' (\"'\" * 5000) (\"'\" * 20000) ((Get-Date).Date.AddDays($_).AddHours(9)) }) + @(New-Appt 'single-1' 'Dentist' 'Main St' 'Bring card' ((Get-Date).Date.AddDays(2).AddHours(15)))",
      '$items = New-Object psobject -Property @{ IncludeRecurrences = $false }',
      '$items | Add-Member -MemberType ScriptMethod -Name Sort -Value { param($k) }',
      '$items | Add-Member -MemberType ScriptMethod -Name Restrict -Value { param($f) $script:occ }',
      "$script:fakeNs = New-Object psobject -Property @{ Folders = @(New-Object psobject -Property @{ FolderPath = '\\\\me@example.com\\Calendar'; Name = 'Calendar'; Folders = @(); Items = $items }) }",
      '$outlook = New-Object psobject',
      '$outlook | Add-Member -MemberType ScriptMethod -Name GetNamespace -Value { param($n) $script:fakeNs }'
    ].join('\r\n')
    const acc = account({ provider: 'outlook-local' })
    db.upsertAccount(acc)

    const res = await importOutlookCalendar('\\\\me@example.com\\Calendar', acc, db)

    expect(res).toMatchObject({ ok: true, imported: 161, calendarName: 'Calendar' })
    const events = db.listCalendarEvents(Date.now() - 86_400_000, Date.now() + 400 * 86_400_000, ['acc-1'])
    const daily = events.filter((e) => e.title === 'Daily')
    expect(daily).toHaveLength(160)
    expect(escapedJsonBytes(daily[0].location)).toBeLessThanOrEqual(8192)
    expect(daily[0].description.length).toBeGreaterThan(10_000)
    expect(escapedJsonBytes(daily[0].description)).toBeLessThanOrEqual(98304)
    expect(events.find((e) => e.title === 'Dentist')).toMatchObject({ location: 'Main St', description: 'Bring card', readOnly: true })
  }, 120_000)
})

describe('phone calendar feed redirects', () => {
  it('checks every redirect target before requesting it and stops after five hops', async () => {
    const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:Standup\r\nDTSTART:20261201T150000Z\r\nDTEND:20261201T153000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
    // The native GET never follows a redirect and hands back Location resolved against the request
    const redirect = (location: string) => ({ status: 302, location, body: '' })
    nativeGet.mockImplementation(async (url: string) =>
      url.endsWith('/lan.ics') ? redirect('http://192.168.1.1/apply')
        : url.endsWith('/loopback.ics') ? redirect('https://127.0.0.1:8080/admin')
          : url.endsWith('/moved.ics') ? redirect('https://calendar.example.com/next.ics')
            : url.endsWith('/loop.ics') ? redirect('https://calendar.example.com/loop.ics')
              : url.endsWith('/two-at.ics') ? redirect('https://calendar.example.com@x@127.0.0.1/admin')
                : url.endsWith('/backslash.ics') ? redirect('https://127.0.0.1\\@calendar.example.com/admin')
                  : { status: 200, location: null, body: ics }
    )
    mobileFeeds = ['lan', 'loopback', 'moved', 'loop', 'two-at', 'backslash'].map((name) => ({
      id: name,
      name,
      url: `https://calendar.example.com/${name}.ics`,
      color: '#000000'
    }))

    const phoneRes = await syncAllPhoneCalendars()
    expect(phoneRes.synced).toBe(1)
    expect(phoneRes.errors).toHaveLength(5)

    const requested = nativeGet.mock.calls.map((call) => String(call[0]))
    expect(requested.filter((u) => !u.startsWith('https://calendar.example.com/'))).toEqual([])
    expect(requested.filter((u) => u.endsWith('/next.ics'))).toHaveLength(1)
    expect(requested.filter((u) => u.endsWith('/loop.ics'))).toHaveLength(6)
  })
})
