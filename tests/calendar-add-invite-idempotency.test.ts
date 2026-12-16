import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { CalendarManager } from '../src/main/calendar/calendar-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, CalendarInvite } from '../src/shared/types'

describe('CalendarManager.addInvite persistence & idempotency (real SQLite)', () => {
  let dir: string
  let db: GlassmailDB
  let manager: CalendarManager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-add-invite-'))
    db = new GlassmailDB(dir)
    const secrets = { get: () => null } as unknown as SecretStore
    manager = new CalendarManager(db, secrets)
  })

  afterEach(() => {
    const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
    if (raw.isOpen !== false) raw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists calendarEventId on the stored invite so reload reflects it and repeat clicks do not duplicate', async () => {
    const account: Account = {
      id: 'acc-imap-1',
      provider: 'imap',
      name: 'Alex Morgan',
      email: 'alex@studio.example',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    const startAt = Date.parse('2026-12-20T16:00:00.000Z')
    const endAt = Date.parse('2026-12-20T17:00:00.000Z')
    const invite: CalendarInvite = {
      uid: 'uid-external-invite-42@partner.example',
      summary: 'Partner Kickoff',
      description: 'Review launch checklist',
      location: 'Room 2A',
      startIso: new Date(startAt).toISOString(),
      endIso: new Date(endAt).toISOString(),
      organizerName: 'Jordan Lee',
      organizerEmail: 'jordan@partner.example',
      rawIcs: 'BEGIN:VCALENDAR\nEND:VCALENDAR'
    }

    const threadId = 'acc-imap-1|thread-invite-1'
    const messageId = 'acc-imap-1|msg-invite-1'
    db.upsertMessageAndThread({
      id: messageId,
      accountId: account.id,
      threadId,
      remoteId: 'rm-1',
      from: { name: 'Jordan Lee', email: 'jordan@partner.example' },
      to: [{ name: 'Alex Morgan', email: 'alex@studio.example' }],
      cc: [],
      bcc: [],
      subject: 'Invitation: Partner Kickoff',
      snippet: 'Partner Kickoff invite',
      bodyText: 'Partner Kickoff invite',
      bodyHtml: '<p>Partner Kickoff invite</p>',
      date: Date.parse('2026-12-15T12:00:00.000Z'),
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
      calendarInvite: invite
    }, 'remote-thread-1')

    // Before addInvite: no calendarEventId linked yet
    const beforeDetail = db.getThreadDetail(threadId)
    expect(beforeDetail?.messages[0].calendarInvite?.calendarEventId).toBeUndefined()

    // First click creates the event and links calendarEventId on the message
    const first = await manager.addInvite(threadId, messageId)
    expect(first.ok).toBe(true)
    expect(first.id).toBeTruthy()

    const reloaded = db.getThreadDetail(threadId)
    expect(reloaded?.messages[0].calendarInvite?.calendarEventId).toBe(first.id)

    // Second click returns the same id without creating a duplicate event
    const second = await manager.addInvite(threadId, messageId)
    expect(second).toEqual({ ok: true, id: first.id })

    const events = db.listCalendarEvents(startAt - 3600_000, endAt + 3600_000, [account.id])
    expect(events).toHaveLength(1)
    expect(events[0].id).toBe(first.id)
    expect(events[0].title).toBe('Partner Kickoff')
  })
})
