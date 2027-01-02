import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { OAuth2Client } from 'google-auth-library'
import { GlassmailDB } from '../src/main/db/database'
import type { GraphClient } from '../src/main/mail/microsoft-graph'
import type { Account } from '../src/shared/types'

const caldavMocks = vi.hoisted(() => ({
  createCalendarObject: vi.fn(),
  updateCalendarObject: vi.fn(),
  fetchCalendars: vi.fn(),
  fetchCalendarObjects: vi.fn()
}))

vi.mock('tsdav', () => ({
  createDAVClient: async () => ({
    fetchCalendars: caldavMocks.fetchCalendars,
    fetchCalendarObjects: caldavMocks.fetchCalendarObjects,
    createCalendarObject: caldavMocks.createCalendarObject,
    updateCalendarObject: caldavMocks.updateCalendarObject
  })
}))

vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'mobile-test-token'),
  invalidateOAuthAccessToken: vi.fn()
}))

const mobileDbMocks = vi.hoisted(() => ({
  upsertCalendarEvents: vi.fn(),
  updateCalendarEventFields: vi.fn(),
  deleteCalendarEventById: vi.fn(),
  pruneCalendarEvents: vi.fn(),
  listAccounts: vi.fn(() => []),
  listCalendarFeeds: vi.fn(() => []),
  upsertCalendarFeed: vi.fn(),
  getKvSetting: vi.fn(() => null),
  setKvSetting: vi.fn()
}))

vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  httpsGetWithoutRedirects: vi.fn(),
  getSecret: async () => null,
  setSecret: async () => true
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => mobileDbMocks)

import { createGoogleCalendarEvent, updateGoogleCalendarEvent } from '../src/main/calendar/google-calendar'
import { createMicrosoftEvent, updateMicrosoftEvent } from '../src/main/calendar/microsoft-calendar'
import { createCalDavEvent, patchCalDavVEventIcs, updateCalDavEvent } from '../src/main/calendar/caldav-sync'
import { createRemoteOrLocalEvent, updateRemoteOrLocalEvent } from '../apps/mobile/src/sync/calendarSync'

const HOUR = 3_600_000

describe('Tentative scheduling hold provider payloads (Desktop & Android)', () => {
  let tmpDir: string
  let db: GlassmailDB

  beforeEach(() => {
    vi.clearAllMocks()
    tmpDir = mkdtempSync(join(tmpdir(), 'everybox-hold-providers-'))
    db = new GlassmailDB(tmpDir)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('Google Calendar sends status "tentative" on create and "confirmed" on patch', async () => {
    const account: Account = {
      id: 'acc-gcal',
      provider: 'gmail',
      name: 'Work Gmail',
      email: 'alex@northwind.example',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    const startAt = Date.UTC(2027, 2, 10, 15, 0)
    const endAt = startAt + HOUR

    const gRequests: Array<{ method?: string; url?: string; params?: Record<string, unknown>; data?: Record<string, unknown> }> = []
    const auth = {
      request: vi.fn(async (opts: { method?: string; url?: string; params?: Record<string, unknown>; data?: Record<string, unknown> }) => {
        gRequests.push(opts)
        if (opts.method === 'POST') {
          return { data: { id: 'g-ev-1', status: 'tentative', summary: '[Hold] Sync' } }
        }
        return { data: { id: 'g-ev-1', status: 'confirmed', summary: 'Sync' } }
      })
    } as unknown as OAuth2Client

    const created = await createGoogleCalendarEvent(
      account,
      auth,
      {
        accountId: account.id,
        title: '[Hold] Sync',
        description: 'Tentative hold',
        startAt,
        endAt,
        allDay: false,
        sendUpdates: 'none',
        showAs: 'tentative'
      },
      db
    )
    expect(created.ok).toBe(true)
    expect(gRequests[0]).toMatchObject({
      method: 'POST',
      params: expect.objectContaining({ sendUpdates: 'none' }),
      data: expect.objectContaining({
        summary: '[Hold] Sync',
        status: 'tentative'
      })
    })
    const storedAfterCreate = db.getCalendarEventById(created.id!)!
    expect(storedAfterCreate.status).toBe('tentative')

    const updated = await updateGoogleCalendarEvent(
      account,
      auth,
      storedAfterCreate,
      {
        eventId: storedAfterCreate.id,
        title: 'Sync',
        description: 'Confirmed',
        startAt,
        endAt,
        allDay: false,
        attendees: ['maya@partner.example'],
        sendUpdates: 'all',
        showAs: 'busy'
      },
      db
    )
    expect(updated.ok).toBe(true)
    expect(gRequests[1]).toMatchObject({
      method: 'PATCH',
      params: expect.objectContaining({ sendUpdates: 'all' }),
      data: expect.objectContaining({
        summary: 'Sync',
        status: 'confirmed'
      })
    })
    expect(db.getCalendarEventById(storedAfterCreate.id)?.status).toBe('confirmed')
  })

  it('Microsoft Graph sends showAs "tentative" on POST and "busy" on PATCH', async () => {
    const account: Account = {
      id: 'acc-ms',
      provider: 'microsoft',
      name: 'Work 365',
      email: 'alex@contoso.example',
      color: '#0ea5e9',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    const startAt = Date.UTC(2027, 2, 11, 16, 0)
    const endAt = startAt + HOUR
    const graphCalls: Array<{ path: string; method?: string; body?: unknown }> = []
    const graph = {
      json: vi.fn(async (path: string, init?: { method?: string; body?: Record<string, unknown> }) => {
        graphCalls.push({ path, method: init?.method, body: init?.body })
        if (init?.method === 'POST') {
          return {
            id: 'ms-ev-1',
            iCalUId: 'ms-uid-1',
            subject: '[Hold] Sync',
            start: { dateTime: new Date(startAt).toISOString().slice(0, 19) },
            end: { dateTime: new Date(endAt).toISOString().slice(0, 19) },
            showAs: 'tentative',
            isOrganizer: true
          }
        }
        return {
          id: 'ms-ev-1',
          iCalUId: 'ms-uid-1',
          subject: 'Sync',
          start: { dateTime: new Date(startAt).toISOString().slice(0, 19) },
          end: { dateTime: new Date(endAt).toISOString().slice(0, 19) },
          showAs: 'busy',
          isOrganizer: true
        }
      })
    } as unknown as GraphClient

    const created = await createMicrosoftEvent(
      account,
      graph,
      {
        accountId: account.id,
        title: '[Hold] Sync',
        description: 'Tentative hold',
        startAt,
        endAt,
        allDay: false,
        sendUpdates: 'none',
        showAs: 'tentative'
      },
      db
    )
    expect(created.ok).toBe(true)
    expect(graphCalls[0]).toMatchObject({
      path: '/me/events',
      method: 'POST',
      body: expect.objectContaining({
        subject: '[Hold] Sync',
        showAs: 'tentative'
      })
    })
    const storedAfterCreate = db.getCalendarEventById(created.id!)!
    expect(storedAfterCreate.status).toBe('tentative')

    const updated = await updateMicrosoftEvent(
      account,
      graph,
      storedAfterCreate,
      {
        eventId: storedAfterCreate.id,
        title: 'Sync',
        description: 'Confirmed',
        startAt,
        endAt,
        allDay: false,
        attendees: ['maya@partner.example'],
        sendUpdates: 'all',
        showAs: 'busy'
      },
      db
    )
    expect(updated.ok).toBe(true)
    expect(graphCalls[1]).toMatchObject({
      path: '/me/events/ms-ev-1',
      method: 'PATCH',
      body: expect.objectContaining({
        subject: 'Sync',
        showAs: 'busy'
      })
    })
    expect(db.getCalendarEventById(storedAfterCreate.id)?.status).toBe('confirmed')
  })

  it('CalDAV writes STATUS:TENTATIVE on create and patches STATUS:CONFIRMED on update', async () => {
    const account: Account = {
      id: 'acc-caldav',
      provider: 'imap',
      name: 'Fastmail',
      email: 'alex@fastmail.example',
      color: '#8b5cf6',
      caldavUrl: 'https://caldav.fastmail.example/dav/calendars/user/alex/',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    const secrets = {
      get: vi.fn((key: string) => (key.includes('caldav') || key.includes('imap') ? 'app-secret' : undefined))
    } as unknown as Parameters<typeof createCalDavEvent>[1]

    const startAt = Date.UTC(2027, 2, 12, 17, 0)
    const endAt = startAt + HOUR
    const calendarUrl = 'https://caldav.fastmail.example/dav/calendars/user/alex/default/'
    caldavMocks.fetchCalendars.mockResolvedValue([{ url: calendarUrl, displayName: 'Work', components: ['VEVENT'] }])

    let uploadedIcs = ''
    caldavMocks.createCalendarObject.mockImplementationOnce(async (args: { iCalString: string; filename: string }) => {
      uploadedIcs = args.iCalString
      return { ok: true, status: 201, url: `${calendarUrl}${args.filename}`, headers: new Headers() }
    })

    const created = await createCalDavEvent(
      account,
      secrets,
      {
        accountId: account.id,
        title: '[Hold] Sync',
        description: 'Tentative hold',
        startAt,
        endAt,
        allDay: false,
        showAs: 'tentative'
      },
      db
    )
    expect(created.ok).toBe(true)
    expect(uploadedIcs).toContain('STATUS:TENTATIVE')
    const storedAfterCreate = db.getCalendarEventById(created.id!)!
    expect(storedAfterCreate.status).toBe('tentative')

    // Patching directly flips STATUS to CONFIRMED
    const patchedIcs = patchCalDavVEventIcs(uploadedIcs, storedAfterCreate.remoteId, {
      title: 'Sync',
      description: 'Confirmed',
      startAt,
      endAt,
      allDay: false,
      showAs: 'busy'
    })
    expect(patchedIcs).toContain('STATUS:CONFIRMED')
    expect(patchedIcs).not.toContain('STATUS:TENTATIVE')

    // Full updateCalDavEvent flow sends STATUS:CONFIRMED and persists status 'confirmed'
    caldavMocks.fetchCalendarObjects.mockResolvedValueOnce([
      { url: storedAfterCreate.caldavObjectUrl, etag: '"e1"', data: uploadedIcs }
    ])
    let updatedIcs = ''
    caldavMocks.updateCalendarObject.mockImplementationOnce(async (args: { calendarObject: { data: string } }) => {
      updatedIcs = args.calendarObject.data
      return { ok: true, status: 204, headers: new Headers() }
    })

    const updated = await updateCalDavEvent(
      account,
      secrets,
      storedAfterCreate,
      {
        eventId: storedAfterCreate.id,
        title: 'Sync',
        description: 'Confirmed',
        startAt,
        endAt,
        allDay: false,
        attendees: ['maya@partner.example'],
        showAs: 'busy'
      },
      db
    )
    expect(updated.ok).toBe(true)
    expect(updatedIcs).toContain('STATUS:CONFIRMED')
    expect(db.getCalendarEventById(storedAfterCreate.id)?.status).toBe('confirmed')
  })

  it('Android calendarSync sends tentative on create and confirmed/busy on update for Google and Microsoft', async () => {
    const startAt = Date.UTC(2027, 2, 15, 14, 0)
    const endAt = startAt + HOUR
    const fetchCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : {}
      })
      return new Response(JSON.stringify({ id: 'remote-1' }), { status: 200 })
    }) as typeof fetch

    try {
      const gAccount = {
        id: 'm-gcal',
        provider: 'gmail' as const,
        name: 'Gmail',
        email: 'alex@northwind.example',
        color: '#3b82f6',
        isEnabled: true
      }
      const createdG = await createRemoteOrLocalEvent({
        account: gAccount,
        title: '[Hold] Call',
        startAt,
        endAt,
        allDay: false,
        showAs: 'tentative'
      })
      expect(createdG?.status).toBe('tentative')
      expect(fetchCalls[0]).toMatchObject({
        method: 'POST',
        body: expect.objectContaining({ summary: '[Hold] Call', status: 'tentative' })
      })

      await updateRemoteOrLocalEvent(
        gAccount,
        {
          id: createdG!.id,
          accountId: gAccount.id,
          accountColor: gAccount.color,
          accountEmail: gAccount.email,
          calendarId: 'primary',
          calendarName: 'Gmail',
          remoteId: 'remote-1',
          title: '[Hold] Call',
          description: '',
          location: '',
          startAt,
          endAt,
          allDay: false,
          attendees: [],
          status: 'tentative',
          source: 'google'
        },
        {
          title: 'Call',
          startAt,
          endAt,
          allDay: false,
          location: '',
          description: 'Confirmed',
          attendees: ['maya@partner.example'],
          sendUpdates: 'all',
          showAs: 'busy'
        }
      )
      expect(fetchCalls[1]).toMatchObject({
        method: 'PATCH',
        body: expect.objectContaining({ summary: 'Call', status: 'confirmed' })
      })
      expect(mobileDbMocks.updateCalendarEventFields).toHaveBeenCalledWith(
        createdG!.id,
        expect.objectContaining({ status: 'confirmed' })
      )

      const msAccount = {
        id: 'm-ms',
        provider: 'microsoft' as const,
        name: 'Outlook',
        email: 'alex@contoso.example',
        color: '#0ea5e9',
        isEnabled: true
      }
      const createdMs = await createRemoteOrLocalEvent({
        account: msAccount,
        title: '[Hold] Review',
        startAt,
        endAt,
        allDay: false,
        showAs: 'tentative'
      })
      expect(createdMs?.status).toBe('tentative')
      expect(fetchCalls[2]).toMatchObject({
        method: 'POST',
        body: expect.objectContaining({ subject: '[Hold] Review', showAs: 'tentative' })
      })

      await updateRemoteOrLocalEvent(
        msAccount,
        {
          id: createdMs!.id,
          accountId: msAccount.id,
          accountColor: msAccount.color,
          accountEmail: msAccount.email,
          calendarId: 'primary',
          calendarName: 'Outlook',
          remoteId: 'remote-1',
          title: '[Hold] Review',
          description: '',
          location: '',
          startAt,
          endAt,
          allDay: false,
          attendees: [],
          status: 'tentative',
          source: 'microsoft'
        },
        {
          title: 'Review',
          startAt,
          endAt,
          allDay: false,
          location: '',
          description: 'Confirmed',
          attendees: ['maya@partner.example'],
          sendUpdates: 'all',
          showAs: 'busy'
        }
      )
      expect(fetchCalls[3]).toMatchObject({
        method: 'PATCH',
        body: expect.objectContaining({ subject: 'Review', showAs: 'busy' })
      })
      expect(mobileDbMocks.updateCalendarEventFields).toHaveBeenCalledWith(
        createdMs!.id,
        expect.objectContaining({ status: 'confirmed' })
      )
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
