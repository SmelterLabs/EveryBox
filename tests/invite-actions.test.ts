import { pairAsPhone } from './pairing-helper'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { CalendarManager } from '../src/main/calendar/calendar-manager'
import { buildItipCounterIcs, prepareForwardIcs } from '../src/main/calendar/caldav-sync'
import { CompanionBridge } from '../src/main/companion/bridge'
import { openCompanionReply, sealCompanionRequest } from '../packages/shared/src/companion'
import { findTimeConflicts } from '../packages/shared/src/calendar-conflicts'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, CalendarInvite, SendEmailPayload } from '../src/shared/types'

const HOUR = 3600_000
const START = Date.parse('2027-03-10T15:00:00.000Z')
const END = START + HOUR
const THREAD = 'acc-work|thread-invite'
const MESSAGE = 'acc-work|msg-invite'
const RAW_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:kickoff-42@partner.example',
  'DTSTART:20270310T150000Z',
  'DTEND:20270310T160000Z',
  'SUMMARY:Partner Kickoff',
  'ORGANIZER;CN="Jordan Lee":mailto:jordan@partner.example',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@studio.example',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n')

function account(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-work',
    provider: 'imap',
    name: 'Alex Morgan',
    email: 'alex@studio.example',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  } as Account
}

function invite(overrides: Partial<CalendarInvite> = {}): CalendarInvite {
  return {
    uid: 'kickoff-42@partner.example',
    summary: 'Partner Kickoff',
    description: 'Review the launch checklist',
    location: 'Room 2A',
    startIso: new Date(START).toISOString(),
    endIso: new Date(END).toISOString(),
    organizerName: 'Jordan Lee',
    organizerEmail: 'jordan@partner.example',
    method: 'REQUEST',
    rawIcs: RAW_ICS,
    ...overrides
  }
}

let dir: string
let db: GlassmailDB
let manager: CalendarManager
let sent: SendEmailPayload[]
let sendResult: { ok: boolean; error?: string }

function storeInvite(
  inv: CalendarInvite,
  opts: { accountId?: string; threadId?: string; messageId?: string; senderVerified?: boolean } = {}
): void {
  const accountId = opts.accountId ?? 'acc-work'
  db.upsertMessageAndThread(
    {
      id: opts.messageId ?? MESSAGE,
      accountId,
      threadId: opts.threadId ?? THREAD,
      remoteId: 'rm-1',
      messageIdHeader: '<invite-1@partner.example>',
      from: { name: 'Jordan Lee', email: 'jordan@partner.example' },
      to: [{ name: 'Alex Morgan', email: 'alex@studio.example' }],
      cc: [],
      bcc: [],
      subject: 'Invitation: Partner Kickoff',
      snippet: 'Partner Kickoff invite',
      bodyText: 'Partner Kickoff invite',
      bodyHtml: '<p>Partner Kickoff invite</p>',
      date: Date.parse('2027-03-01T12:00:00.000Z'),
      isRead: true,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: opts.senderVerified,
      calendarInvite: inv
    },
    'remote-thread-1'
  )
}

/** Stores a further invite as its own message and returns how to name it. */
let variantSeq = 0
function storeVariant(
  inv: CalendarInvite,
  opts: { accountId?: string; senderVerified?: boolean } = {}
): { threadId: string; messageId: string } {
  variantSeq += 1
  const accountId = opts.accountId ?? 'acc-work'
  const ids = { threadId: `${accountId}|thread-v${variantSeq}`, messageId: `${accountId}|msg-v${variantSeq}` }
  storeInvite(inv, { ...opts, ...ids })
  return ids
}

function storeEvent(id: string, title: string, startAt: number, endAt: number, organizerEmail?: string): void {
  db.upsertCalendarEvent({
    id,
    accountId: 'acc-work',
    calendarId: 'primary',
    calendarName: 'Work',
    remoteId: id,
    title,
    description: '',
    location: '',
    organizer: organizerEmail ? { email: organizerEmail } : undefined,
    startAt,
    endAt,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'local',
    readOnly: false
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-invite-actions-'))
  db = new GlassmailDB(dir)
  manager = new CalendarManager(db, { get: () => null } as unknown as SecretStore)
  sent = []
  sendResult = { ok: true }
  manager.setMailSender(async (payload) => {
    sent.push(payload)
    return sendResult
  })
  db.upsertAccount(account())
})

afterEach(() => {
  const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
  if (raw.isOpen !== false) raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('calendar text for a proposed time and a forwarded invite', () => {
  it('builds a counter-proposal that keeps the meeting and offers the new time', () => {
    const ics = buildItipCounterIcs({
      uid: 'kickoff-42@partner.example',
      summary: 'Partner Kickoff',
      proposedStartAt: START + 2 * HOUR,
      proposedEndAt: END + 2 * HOUR,
      allDay: false,
      organizerEmail: 'jordan@partner.example',
      organizerName: 'Jordan Lee',
      attendeeEmail: 'alex@studio.example',
      comment: 'Stuck until 4; could we\nstart later?'
    })
    expect(ics).toContain('METHOD:COUNTER\r\n')
    expect(ics).toContain('UID:kickoff-42@partner.example\r\n')
    expect(ics).toContain('DTSTART:20270310T170000Z\r\n')
    expect(ics).toContain('DTEND:20270310T180000Z\r\n')
    expect(ics).toContain('ORGANIZER;CN="Jordan Lee":mailto:jordan@partner.example\r\n')
    expect(ics).toContain('ATTENDEE;PARTSTAT=TENTATIVE:mailto:alex@studio.example\r\n')
    // A note stays one escaped line: it cannot start a property of its own
    expect(ics).toContain('COMMENT:Stuck until 4\\; could we\\nstart later?\r\n')
  })

  it('keeps a line break in a name or address from adding calendar lines', () => {
    const ics = buildItipCounterIcs({
      uid: 'u1\r\nATTENDEE:mailto:extra@example.com',
      summary: 'Sync',
      proposedStartAt: START,
      proposedEndAt: END,
      allDay: false,
      organizerEmail: 'jordan@partner.example\r\nBCC:x@example.com',
      attendeeEmail: 'alex@studio.example'
    })
    expect(ics.split('\r\n').filter((l) => l.startsWith('ATTENDEE'))).toHaveLength(1)
    expect(ics).not.toContain('\r\nBCC:')
  })

  it('sends a forwarded invite as a request and refuses text that is not one calendar with an event', () => {
    const cancelled = RAW_ICS.replace('METHOD:REQUEST', 'METHOD:PUBLISH')
    expect(prepareForwardIcs(cancelled)).toContain('\r\nMETHOD:REQUEST\r\n')
    const noMethod = RAW_ICS.replace('METHOD:REQUEST\r\n', '')
    const prepared = prepareForwardIcs(noMethod)
    expect(prepared?.startsWith('BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\n')).toBe(true)
    expect(prepared).toContain('UID:kickoff-42@partner.example')
    expect(prepareForwardIcs('BEGIN:VCALENDAR\nEND:VCALENDAR')).toBeNull()
    expect(prepareForwardIcs('hello')).toBeNull()
    expect(prepareForwardIcs(`${RAW_ICS}\r\n${RAW_ICS}`)).toBeNull()
    expect(prepareForwardIcs('')).toBeNull()
  })
})

describe('time clashes', () => {
  const events = [
    { id: 'a', title: 'Standup', startAt: START - HOUR, endAt: START },
    { id: 'b', title: 'Design Review', startAt: START + HOUR / 2, endAt: END + HOUR },
    { id: 'c', title: 'Holiday', startAt: START - 12 * HOUR, endAt: START + 12 * HOUR, allDay: true },
    { id: 'd', title: 'Dropped', startAt: START, endAt: END, status: 'cancelled' },
    { id: 'e', title: 'partner  kickoff', startAt: START + 60_000, endAt: END },
    { id: 'f', title: 'Design Review', startAt: START + HOUR / 2, endAt: END + HOUR }
  ]

  it('finds overlapping timed entries and leaves out the meeting itself, all-day and cancelled ones', () => {
    const found = findTimeConflicts({ startAt: START, endAt: END, summary: 'Partner Kickoff' }, events)
    // An entry that only touches the window's edge does not clash; the same meeting in two accounts counts once
    expect(found.map((e) => e.id)).toEqual(['b'])
    expect(findTimeConflicts({ startAt: START, endAt: END, excludeEventIds: ['b', 'f', 'e'] }, events)).toEqual([])
  })

  it('has no clashes for an all-day or malformed window', () => {
    expect(findTimeConflicts({ startAt: START, endAt: END, allDay: true }, events)).toEqual([])
    expect(findTimeConflicts({ startAt: END, endAt: START }, events)).toEqual([])
    expect(findTimeConflicts({ startAt: Number.NaN, endAt: END }, events)).toEqual([])
  })
})

describe('Propose new time', () => {
  it('mails the organizer a counter-proposal from the invite account, in the invite thread', async () => {
    storeInvite(invite())
    const res = await manager.proposeNewTime(THREAD, MESSAGE, {
      startAt: START + 2 * HOUR,
      endAt: END + 2 * HOUR,
      comment: 'Could we start later?'
    })
    expect(res).toEqual({ ok: true, delivery: 'counter' })
    expect(sent).toHaveLength(1)
    const mail = sent[0]
    expect(mail.accountId).toBe('acc-work')
    expect(mail.to).toEqual(['jordan@partner.example'])
    expect(mail.subject).toBe('New time proposed: Partner Kickoff')
    expect(mail.replyToMessageId).toBe('<invite-1@partner.example>')
    expect(mail.threadId).toBe(THREAD)
    expect(mail.bodyText).toContain('Alex Morgan proposed a new time for "Partner Kickoff".')
    expect(mail.bodyText).toContain('Could we start later?')
    expect(mail.calendarPart?.method).toBe('COUNTER')
    expect(mail.calendarPart?.content).toContain('METHOD:COUNTER')
    expect(mail.calendarPart?.content).toContain('DTSTART:20270310T170000Z')
    expect(mail.calendarPart?.content).toContain('UID:kickoff-42@partner.example')
    // The stored invite and this user's own answer are untouched
    expect(db.getThreadDetail(THREAD)?.messages[0].calendarInvite?.status).toBeUndefined()
  })

  it('falls back to an email with the calendar file where the service has no counter-proposal', async () => {
    db.upsertAccount(account({ id: 'acc-g', provider: 'gmail', email: 'alex@mail.example' }))
    const g = storeVariant(invite(), { accountId: 'acc-g' })
    const res = await manager.proposeNewTime(g.threadId, g.messageId, { startAt: START + HOUR, endAt: END + HOUR })
    expect(res).toEqual({ ok: true, delivery: 'email' })
    expect(sent[0].bodyText).toContain('Proposed: ')
    expect(sent[0].bodyText).toContain('Current: ')
    expect(sent[0].calendarPart?.method).toBe('COUNTER')
  })

  it('refuses a cancelled meeting, a backwards or endless time, the organizer and a missing invite', async () => {
    const gone = storeVariant(invite({ status: 'CANCELLED' }))
    expect((await manager.proposeNewTime(gone.threadId, gone.messageId, { startAt: START, endAt: END })).ok).toBe(false)
    storeInvite(invite())
    expect((await manager.proposeNewTime(THREAD, MESSAGE, { startAt: END, endAt: START })).ok).toBe(false)
    expect((await manager.proposeNewTime(THREAD, MESSAGE, { startAt: START, endAt: START + 30 * 24 * HOUR })).ok).toBe(false)
    expect((await manager.proposeNewTime(THREAD, MESSAGE, { startAt: Number.NaN, endAt: END })).ok).toBe(false)
    expect((await manager.proposeNewTime(THREAD, 'nope', { startAt: START, endAt: END })).ok).toBe(false)
    const mine = storeVariant(invite({ organizerEmail: 'Alex@Studio.example' }))
    const own = await manager.proposeNewTime(mine.threadId, mine.messageId, { startAt: START, endAt: END })
    expect(own.ok).toBe(false)
    expect(own.error).toContain('You organize this meeting')
    expect(sent).toEqual([])
  })

  it('reports a failed send and never writes to an organizer address that is not one address', async () => {
    storeInvite(invite())
    sendResult = { ok: false, error: 'SMTP refused the message.' }
    expect(await manager.proposeNewTime(THREAD, MESSAGE, { startAt: START, endAt: END })).toEqual({
      ok: false,
      error: 'SMTP refused the message.'
    })
    sent = []
    const two = storeVariant(invite({ organizerEmail: 'jordan@partner.example, other@example.com' }))
    expect((await manager.proposeNewTime(two.threadId, two.messageId, { startAt: START, endAt: END })).ok).toBe(false)
    expect(sent).toEqual([])
  })
})

describe('Forward invite', () => {
  it('sends the invite on with its calendar file, not just text', async () => {
    storeInvite(invite({ meetingUrl: 'https://meet.example.com/kickoff' }))
    const res = await manager.forwardInvite(THREAD, MESSAGE, {
      to: ['sam@studio.example', ' Sam@Studio.example ', 'priya@studio.example'],
      note: 'You should join this one.'
    })
    expect(res).toEqual({ ok: true })
    const mail = sent[0]
    expect(mail.to).toEqual(['sam@studio.example', 'priya@studio.example'])
    expect(mail.subject).toBe('Fwd: Partner Kickoff')
    expect(mail.bodyText.startsWith('You should join this one.')).toBe(true)
    expect(mail.bodyText).toContain('Meeting: Partner Kickoff')
    expect(mail.bodyText).toContain('Where: Room 2A')
    expect(mail.bodyText).toContain('Organizer: Jordan Lee <jordan@partner.example>')
    expect(mail.bodyText).toContain('Link: https://meet.example.com/kickoff')
    expect(mail.calendarPart?.method).toBe('REQUEST')
    // The meeting keeps its identity and organizer, so a reply reaches the organizer
    expect(mail.calendarPart?.content).toContain('UID:kickoff-42@partner.example')
    expect(mail.calendarPart?.content).toContain('ORGANIZER;CN="Jordan Lee":mailto:jordan@partner.example')
  })

  it('refuses bad recipients, too many, a cancelled meeting and an invite with no calendar file', async () => {
    storeInvite(invite())
    expect((await manager.forwardInvite(THREAD, MESSAGE, { to: [] })).ok).toBe(false)
    expect((await manager.forwardInvite(THREAD, MESSAGE, { to: ['not-an-address'] })).ok).toBe(false)
    expect((await manager.forwardInvite(THREAD, MESSAGE, { to: ['a@example.com\r\nBcc: x@example.com'] })).ok).toBe(false)
    expect((await manager.forwardInvite(THREAD, MESSAGE, { to: ['Sam <sam@studio.example>'] })).ok).toBe(false)
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@example.com`)
    expect((await manager.forwardInvite(THREAD, MESSAGE, { to: many })).ok).toBe(false)
    const gone = storeVariant(invite({ method: 'CANCEL' }))
    expect((await manager.forwardInvite(gone.threadId, gone.messageId, { to: ['sam@studio.example'] })).ok).toBe(false)
    const bare = storeVariant(invite({ rawIcs: 'BEGIN:VCALENDAR\nEND:VCALENDAR' }))
    expect((await manager.forwardInvite(bare.threadId, bare.messageId, { to: ['sam@studio.example'] })).ok).toBe(false)
    expect(sent).toEqual([])
  })
})

// ---- The same actions as a paired phone asks for them -------------------------------------------

type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
type Reply = { status: number; json: Record<string, unknown> }

describe('Companion Bridge: invites and event editing', () => {
  let server: Server
  let bridge: CompanionBridge

  beforeEach(async () => {
    const secretValues = new Map<string, string>()
    const secrets = {
      get: (k: string) => secretValues.get(k),
      set: (k: string, v: string) => void secretValues.set(k, v),
      delete: (k: string) => void secretValues.delete(k)
    }
    db.setRawKv('companion_bridge_enabled', '1')
    db.upsertAccount(account({ id: 'acc-off', email: 'old@studio.example', isEnabled: false }))
    const syncManager = { syncThreadMutationToRemote: async () => undefined, sendEmail: async () => ({ ok: true }) }
    bridge = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined, manager)
    ;(bridge as unknown as { start(): void }).start = () => undefined
    server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })

  afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())))

  function post(body: unknown): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/api/companion' },
        (res) => {
          let text = ''
          res.on('data', (chunk) => (text += chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }))
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }

  type Device = { secret: string; deviceId?: string }
  async function call(device: Device, path: string, body: Record<string, unknown> = {}): Promise<Reply> {
    const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), (n) =>
      new Uint8Array(randomBytes(n))
    )
    const res = await post(envelope)
    const reply = openCompanionReply(device.secret, envelope.n, res.json)
    return reply ? { status: reply.status, json: reply.body } : res
  }
  async function pair(): Promise<Device> {
    const secret = new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
    const res = await pairAsPhone(bridge, call, secret, { phoneId: 'phone-1' })
    return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
  }
  const target = { threadId: THREAD, messageId: MESSAGE }

  it('sends each invite with what the card needs and which actions apply, but never the raw calendar file', async () => {
    storeInvite(invite())
    const device = await pair()
    const res = await call(device, '/sync', { accountId: 'acc-work', includeCalendar: false })
    const [thread] = res.json.threads as Array<{ messages: Array<{ calendarInvite?: Record<string, unknown> }> }>
    const sentInvite = thread.messages[0].calendarInvite
    expect(sentInvite).toMatchObject({
      uid: 'kickoff-42@partner.example',
      summary: 'Partner Kickoff',
      location: 'Room 2A',
      organizerEmail: 'jordan@partner.example',
      canRsvp: true,
      canRemoveCancelled: false,
      canProposeNewTime: true,
      canForward: true
    })
    expect(sentInvite).not.toHaveProperty('rawIcs')
    expect(JSON.stringify(res.json)).not.toContain('BEGIN:VCALENDAR')
  })

  it('answers an invite: Accept, Maybe and Decline reach the calendar and the stored invite', async () => {
    storeInvite(invite())
    // On the calendar already, as an event of this user's own, so the answer needs no outgoing mail
    const added = await manager.createEvent({ accountId: 'acc-work', title: 'Partner Kickoff', startAt: START, endAt: END, allDay: false })
    db.updateMessageInviteStatus(MESSAGE, 'NEEDS-ACTION', String(added.id))
    const device = await pair()
    for (const [response, status] of [
      ['accepted', 'ACCEPTED'],
      ['tentative', 'TENTATIVE'],
      ['declined', 'DECLINED']
    ] as const) {
      const res = await call(device, '/invite/respond', { ...target, response })
      expect(res.status).toBe(200)
      expect(res.json.ok).toBe(true)
      expect(db.getThreadDetail(THREAD)?.messages[0].calendarInvite?.status).toBe(status)
    }
    const event = db.getCalendarEventById(String(added.id))
    expect(event?.attendees.find((a) => a.email === 'alex@studio.example')?.status).toBe('declined')
    expect((await call(device, '/invite/respond', { ...target, response: 'yes' })).status).toBe(400)
    expect((await call(device, '/invite/respond', { threadId: THREAD, messageId: 'nope', response: 'accepted' })).status).toBe(404)
  })

  it('reports clashes with the calendar for an invite', async () => {
    storeInvite(invite())
    storeEvent('ev-clash', 'Design Review', START + HOUR / 2, END + HOUR)
    storeEvent('ev-clear', 'Lunch', START - 3 * HOUR, START - 2 * HOUR)
    const device = await pair()
    const res = await call(device, '/invite/conflicts', target)
    expect(res.status).toBe(200)
    expect(res.json.conflicts).toEqual([
      expect.objectContaining({ id: 'ev-clash', title: 'Design Review', accountId: 'acc-work' })
    ])
  })

  it('removes a cancelled meeting only for a verified cancellation from its organizer', async () => {
    storeEvent('ev-kickoff', 'Partner Kickoff', START, END, 'jordan@partner.example')
    storeInvite(invite({ method: 'CANCEL', status: 'CANCELLED', calendarEventId: 'ev-kickoff' }), { senderVerified: false })
    const device = await pair()
    const refused = await call(device, '/invite/remove-cancelled', target)
    expect(refused.status).toBe(400)
    expect(String(refused.json.error)).toContain('could not be verified')
    expect(db.getCalendarEventById('ev-kickoff')).not.toBeNull()

    const verified = storeVariant(invite({ method: 'CANCEL', status: 'CANCELLED', calendarEventId: 'ev-kickoff' }), {
      senderVerified: true
    })
    const removed = await call(device, '/invite/remove-cancelled', verified)
    expect(removed.status).toBe(200)
    expect(db.getCalendarEventById('ev-kickoff')).toBeNull()
  })

  it('refuses to remove a meeting that was not cancelled', async () => {
    storeEvent('ev-kickoff', 'Partner Kickoff', START, END, 'jordan@partner.example')
    storeInvite(invite({ calendarEventId: 'ev-kickoff' }), { senderVerified: true })
    const device = await pair()
    expect((await call(device, '/invite/remove-cancelled', target)).status).toBe(400)
    expect(db.getCalendarEventById('ev-kickoff')).not.toBeNull()
  })

  it('proposes a new time and forwards an invite through the desktop', async () => {
    storeInvite(invite())
    const device = await pair()
    const proposed = await call(device, '/invite/propose-time', {
      ...target,
      startAt: START + 2 * HOUR,
      endAt: END + 2 * HOUR,
      comment: 'Later works better'
    })
    expect(proposed.status).toBe(200)
    expect(proposed.json).toMatchObject({ ok: true, delivery: 'counter' })
    expect(sent[0].calendarPart?.method).toBe('COUNTER')

    const forwarded = await call(device, '/invite/forward', { ...target, to: ['sam@studio.example'], note: 'FYI' })
    expect(forwarded.status).toBe(200)
    expect(sent[1].to).toEqual(['sam@studio.example'])
    expect(sent[1].calendarPart?.method).toBe('REQUEST')

    expect((await call(device, '/invite/propose-time', { ...target, startAt: 'soon', endAt: END })).status).toBe(400)
    expect((await call(device, '/invite/propose-time', { ...target, startAt: END, endAt: START })).status).toBe(400)
    expect((await call(device, '/invite/forward', { ...target, to: 'sam@studio.example' })).status).toBe(400)
    expect((await call(device, '/invite/forward', { ...target, to: ['nobody'] })).status).toBe(400)
    expect(sent).toHaveLength(2)
  })

  it('edits an event: title, time, place and notes change and its guests stay', async () => {
    db.upsertCalendarEvent({
      id: 'ev-edit',
      accountId: 'acc-work',
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'ev-edit',
      title: 'Draft review',
      description: '',
      location: '',
      startAt: START,
      endAt: END,
      allDay: false,
      attendees: [{ email: 'sam@studio.example' }],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    })
    const device = await pair()
    const res = await call(device, '/calendar/update', {
      eventId: 'ev-edit',
      title: '  Final review  ',
      startAt: START + HOUR,
      endAt: END + 2 * HOUR,
      allDay: false,
      location: 'Room 4',
      description: 'Bring the printouts'
    })
    expect(res.status).toBe(200)
    expect(db.getCalendarEventById('ev-edit')).toMatchObject({
      title: 'Final review',
      startAt: START + HOUR,
      endAt: END + 2 * HOUR,
      location: 'Room 4',
      description: 'Bring the printouts',
      attendees: [{ email: 'sam@studio.example' }]
    })
  })

  it('refuses edits that are malformed, to a read-only event, or to an account the phone was not shown', async () => {
    storeEvent('ev-edit', 'Draft review', START, END)
    db.upsertCalendarEvent({
      id: 'ev-feed',
      accountId: 'acc-work',
      calendarId: 'feed',
      calendarName: 'Holidays',
      remoteId: 'ev-feed',
      title: 'Holiday',
      startAt: START,
      endAt: END,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'ics',
      readOnly: true
    })
    db.upsertCalendarEvent({
      id: 'ev-other',
      accountId: 'acc-off',
      calendarId: 'primary',
      calendarName: 'Old',
      remoteId: 'ev-other',
      title: 'Private',
      startAt: START,
      endAt: END,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    })
    const device = await pair()
    const edit = { title: 'X', startAt: START, endAt: END, allDay: false }
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'missing' })).status).toBe(404)
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'ev-feed' })).status).toBe(403)
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'ev-other' })).status).toBe(400)
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'ev-edit', title: '  ' })).status).toBe(400)
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'ev-edit', endAt: START })).status).toBe(400)
    expect((await call(device, '/calendar/update', { ...edit, eventId: 'ev-edit', location: 7 })).status).toBe(400)
    expect(db.getCalendarEventById('ev-edit')?.title).toBe('Draft review')
    expect(db.getCalendarEventById('ev-other')?.title).toBe('Private')
  })

  it('keeps every invite action to accounts the phone was shown, and to a paired phone', async () => {
    db.upsertAccount(account({ id: 'acc-off', email: 'old@studio.example', isEnabled: false }))
    storeInvite(invite(), { accountId: 'acc-off', threadId: 'acc-off|t', messageId: 'acc-off|m' })
    const device = await pair()
    const other = { threadId: 'acc-off|t', messageId: 'acc-off|m' }
    expect((await call(device, '/invite/respond', { ...other, response: 'accepted' })).status).toBe(404)
    expect((await call(device, '/invite/conflicts', other)).status).toBe(404)
    expect((await call(device, '/invite/remove-cancelled', other)).status).toBe(404)
    expect((await call(device, '/invite/propose-time', { ...other, startAt: START, endAt: END })).status).toBe(404)
    expect((await call(device, '/invite/forward', { ...other, to: ['sam@studio.example'] })).status).toBe(404)
    expect((await call(device, '/calendar/create-from-implicit', { threadId: 'acc-off|t' })).status).toBe(404)
    expect(sent).toEqual([])

    storeInvite(invite())
    const stranger: Device = { secret: randomBytes(32).toString('base64url'), deviceId: 'nobody' }
    expect((await call(stranger, '/invite/respond', { ...target, response: 'accepted' })).status).toBe(401)
    expect((await call(stranger, '/invite/forward', { ...target, to: ['sam@studio.example'] })).status).toBe(401)
    expect(sent).toEqual([])
  })
})
