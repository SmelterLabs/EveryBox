import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---- Mobile native / Expo mocks ---------------------------------------------------------------
const kvStore = vi.hoisted(() => new Map<string, string>())
const accountsList = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const remoteRefs = vi.hoisted(() => new Map<string, { accountId: string; remoteId: string }>())
const companionImageSettingsMock = vi.hoisted(() => vi.fn())
const companionSnippetsMock = vi.hoisted(() => vi.fn(async () => []))
const companionTrustedSendersMock = vi.hoisted(() => vi.fn())
const companionResolveInlineImagesMock = vi.hoisted(() => vi.fn())
const getValidOAuthAccessTokenMock = vi.hoisted(() => vi.fn(async () => 'oauth-test-token'))

vi.mock('expo-auth-session', () => ({
  makeRedirectUri: () => 'everybox://oauthredirect',
  ResponseType: { Code: 'code' },
  AuthRequest: class {}
}))
vi.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession: () => undefined
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n))
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async () => null,
  setSecret: async () => true,
  deleteSecret: async () => true
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getKvSetting: (key: string) => (kvStore.has(key) ? kvStore.get(key)! : null),
  setKvSetting: (key: string, value: string) => void kvStore.set(key, value),
  listAccounts: () => accountsList,
  searchLocalContacts: () => [],
  getMessageRemoteRef: (messageId: string) => remoteRefs.get(messageId) ?? null
}))
vi.mock('../apps/mobile/src/store/useMobileStore', () => ({
  useMobileStore: {
    getState: () => ({
      isDemoMode: false,
      showToast: vi.fn()
    })
  }
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({
  companionImageSettings: (...args: unknown[]) => companionImageSettingsMock(...args),
  companionSnippets: (...args: unknown[]) => companionSnippetsMock(...args),
  companionTrustedSenders: (...args: unknown[]) => companionTrustedSendersMock(...args),
  searchCompanionContacts: vi.fn(async () => []),
  companionResolveInlineImages: (...args: unknown[]) => companionResolveInlineImagesMock(...args)
}))
vi.mock('../apps/mobile/src/sync/oauthClients', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apps/mobile/src/sync/oauthClients')>()
  return {
    ...actual,
    getValidOAuthAccessToken: (...args: unknown[]) => getValidOAuthAccessTokenMock(...args),
    invalidateOAuthAccessToken: vi.fn()
  }
})

import { useExtrasStore } from '../apps/mobile/src/store/useExtrasStore'
import { buildInitialComposeBody, composeReplyHeaders } from '../apps/mobile/src/data/composeLogic'
import {
  InlineImageFetchTracker,
  resolveInlineImagesForThread
} from '../apps/mobile/src/sync/inlineImages'
import {
  GOOGLE_MAIL_AND_CALENDAR_SCOPES,
  missingGooglePermissions
} from '../apps/mobile/src/sync/oauthClients'
import { GlassmailDB } from '../src/main/db/database'
import { CalendarManager } from '../src/main/calendar/calendar-manager'
import {
  CALDAV_SERIES_DELETE_ONLY_CODE,
  icsContainsRecurringSeries
} from '../src/main/calendar/caldav-sync'
import { CompanionBridge } from '../src/main/companion/bridge'

beforeEach(() => {
  kvStore.clear()
  accountsList.length = 0
  remoteRefs.clear()
  companionImageSettingsMock.mockReset()
  companionSnippetsMock.mockReset().mockResolvedValue([])
  companionTrustedSendersMock.mockReset()
  companionResolveInlineImagesMock.mockReset()
  getValidOAuthAccessTokenMock.mockReset().mockResolvedValue('oauth-test-token')
  useExtrasStore.setState({
    loadedFor: null,
    blockRemoteImages: true,
    trustedImageSenders: [],
    snippets: [],
    sharedWithDesktop: false
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Android standalone remote-image default (useExtrasStore)', () => {
  it('defaults blockRemoteImages to true on fresh standalone installs', () => {
    expect(useExtrasStore.getState().blockRemoteImages).toBe(true)
    useExtrasStore.getState().ensureLoaded()
    expect(useExtrasStore.getState().blockRemoteImages).toBe(true)
  })

  it('respects explicit user opt-in (0) and adopts paired desktop policy when synced', async () => {
    kvStore.set('blockRemoteImages', '0')
    useExtrasStore.getState().ensureLoaded()
    expect(useExtrasStore.getState().blockRemoteImages).toBe(false)

    // Paired desktop overrides when the user has not made an un-synced local change
    accountsList.push({
      id: 'comp-1',
      provider: 'companion',
      isEnabled: true,
      imapHost: 'http://192.168.1.10:42947',
      username: 'acc-desktop'
    })
    companionImageSettingsMock.mockResolvedValue({ senders: ['news@example.com'], blockRemoteImages: true })

    await useExtrasStore.getState().refreshFromDesktop()
    expect(useExtrasStore.getState().blockRemoteImages).toBe(true)
    expect(kvStore.get('blockRemoteImages')).toBe('1')

    // Desktop allowing images is adopted on Android as well
    companionImageSettingsMock.mockResolvedValue({ senders: [], blockRemoteImages: false })
    await useExtrasStore.getState().refreshFromDesktop()
    expect(useExtrasStore.getState().blockRemoteImages).toBe(false)
    expect(kvStore.get('blockRemoteImages')).toBe('0')
  })
})

describe('Android composer headers, quote preservation, and forward attachment guard', () => {
  it('omits In-Reply-To, References, and gmailThreadId when forwarding', () => {
    const headers = composeReplyHeaders({
      mode: 'forward',
      activeAccountId: 'acc-gmail',
      existingDraftInReplyTo: '<legacy-forward-id@example.com>',
      existingDraftReferences: '<legacy-forward-id@example.com>',
      replyThread: { id: 'acc-gmail::18f9abc', accountId: 'acc-gmail' },
      latestReplyMessageId: '<orig@example.com>'
    })
    expect(headers).toEqual({
      inReplyTo: undefined,
      references: undefined,
      gmailThreadId: undefined
    })
  })

  it('passes gmailThreadId on normal full-composer Reply and Reply All for the matching account', () => {
    const reply = composeReplyHeaders({
      mode: 'reply',
      activeAccountId: 'acc-gmail',
      replyThread: { id: 'acc-gmail::18f9abc', accountId: 'acc-gmail' },
      latestReplyMessageId: '<msg-1@example.com>'
    })
    expect(reply).toEqual({
      inReplyTo: '<msg-1@example.com>',
      references: '<msg-1@example.com>',
      gmailThreadId: '18f9abc'
    })

    const replyAll = composeReplyHeaders({
      mode: 'replyAll',
      activeAccountId: 'acc-gmail',
      replyThread: { id: 'acc-gmail::18f9abc', accountId: 'acc-gmail' },
      latestReplyMessageId: '<msg-1@example.com>'
    })
    expect(replyAll.gmailThreadId).toBe('18f9abc')

    // Switching From to another account must not attach the original account's thread ID
    const crossAccount = composeReplyHeaders({
      mode: 'reply',
      activeAccountId: 'acc-other',
      replyThread: { id: 'acc-gmail::18f9abc', accountId: 'acc-gmail' },
      latestReplyMessageId: '<msg-1@example.com>'
    })
    expect(crossAccount.gmailThreadId).toBeUndefined()
    expect(crossAccount.inReplyTo).toBe('<msg-1@example.com>')
  })

  it('preserves quoted reply text when Quick Reply or an AI Draft expands into the full composer', () => {
    const quote = '\n\nOn Today at 09:30, Maya <maya@example.com> wrote:\n> Can we ship Thursday?'
    expect(
      buildInitialComposeBody({
        mode: 'reply',
        offeredBody: 'Sounds good, see you Thursday!  ',
        quotedBody: quote
      })
    ).toBe(`Sounds good, see you Thursday!${quote}`)

    expect(
      buildInitialComposeBody({
        mode: 'replyAll',
        offeredBody: '   ',
        quotedBody: quote
      })
    ).toBe(quote)

    expect(
      buildInitialComposeBody({
        mode: 'reply',
        existingDraftBody: 'Saved draft body',
        offeredBody: 'Ignored',
        quotedBody: quote
      })
    ).toBe('Saved draft body')

    expect(
      buildInitialComposeBody({
        mode: 'new',
        offeredBody: 'Fresh note'
      })
    ).toBe('Fresh note')
  })

  it('disables Send with a loading indicator while forward original attachments are downloading', () => {
    const composeSrc = readFileSync(join(__dirname, '..', 'apps/mobile/app/compose.tsx'), 'utf8')
    expect(composeSrc).toContain('fetchingOriginalsRef')
    expect(composeSrc).toContain('disabled={fetchingOriginals}')
    expect(composeSrc).toContain("fetchingOriginals ? 'Attaching…'")
    expect(composeSrc).toContain('<ActivityIndicator size="small" color={theme.onPrimary} />')
  })
})

describe('Android tablet cid: inline image tracker and direct-account resolution', () => {
  it('never stalls when switching threads mid-flight on tablet and retries cleanly after errors', async () => {
    const tracker = new InlineImageFetchTracker()
    const persisted: Array<{ id: string; html: string }> = []
    let visibleBumps = 0

    let resolveA!: (v: Array<{ id: string; bodyHtml: string }>) => void
    const fetchA = vi.fn(
      () =>
        new Promise<Array<{ id: string; bodyHtml: string }>>((r) => {
          resolveA = r
        })
    )

    // User opens Thread A
    tracker.setActiveThread('thread-A')
    expect(
      tracker.request({
        threadId: 'thread-A',
        messageIds: ['m-1'],
        fetch: fetchA,
        persist: (id, html) => persisted.push({ id, html }),
        onVisibleUpdate: () => visibleBumps++
      })
    ).toBe(true)

    // Duplicate render while in flight does not fire a second request
    expect(
      tracker.request({
        threadId: 'thread-A',
        messageIds: ['m-1'],
        fetch: fetchA,
        persist: (id, html) => persisted.push({ id, html }),
        onVisibleUpdate: () => visibleBumps++
      })
    ).toBe(false)
    expect(fetchA).toHaveBeenCalledTimes(1)

    // User switches to Thread B before Thread A resolves
    tracker.setActiveThread('thread-B')
    resolveA([{ id: 'm-1', bodyHtml: '<img src="data:image/png;base64,AAAA" />' }])
    await Promise.resolve()
    await Promise.resolve()

    // Persisted for when user switches back to A, without spuriously refreshing B
    expect(persisted).toEqual([{ id: 'm-1', html: '<img src="data:image/png;base64,AAAA" />' }])
    expect(visibleBumps).toBe(0)

    // Switching away and back BEFORE fetch settles refreshes A once settled
    let resolveC!: (v: Array<{ id: string; bodyHtml: string }>) => void
    const fetchC = vi.fn(
      () =>
        new Promise<Array<{ id: string; bodyHtml: string }>>((r) => {
          resolveC = r
        })
    )
    tracker.setActiveThread('thread-C')
    tracker.request({
      threadId: 'thread-C',
      messageIds: ['m-c'],
      fetch: fetchC,
      persist: (id, html) => persisted.push({ id, html }),
      onVisibleUpdate: () => visibleBumps++
    })
    tracker.setActiveThread('thread-B')
    tracker.setActiveThread('thread-C')
    resolveC([{ id: 'm-c', bodyHtml: '<img src="data:image/png;base64,CCCC" />' }])
    await Promise.resolve()
    await Promise.resolve()
    expect(visibleBumps).toBe(1)

    // Failed fetch does not permanently poison the thread key
    const fetchD = vi
      .fn<() => Promise<Array<{ id: string; bodyHtml: string }>>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'm-d', bodyHtml: '<img src="data:image/png;base64,DDDD" />' }])
    tracker.setActiveThread('thread-D')
    tracker.request({
      threadId: 'thread-D',
      messageIds: ['m-d'],
      fetch: fetchD,
      persist: (id, html) => persisted.push({ id, html }),
      onVisibleUpdate: () => visibleBumps++
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(visibleBumps).toBe(1)

    // Retry succeeds cleanly
    expect(
      tracker.request({
        threadId: 'thread-D',
        messageIds: ['m-d'],
        fetch: fetchD,
        persist: (id, html) => persisted.push({ id, html }),
        onVisibleUpdate: () => visibleBumps++
      })
    ).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(fetchD).toHaveBeenCalledTimes(2)
    expect(visibleBumps).toBe(2)
  })

  it('resolves cid: inline raster images for direct Gmail and Microsoft accounts (and ignores unsafe SVG)', async () => {
    remoteRefs.set('acc-g|gm-1', { accountId: 'acc-g', remoteId: 'gm-1' })
    remoteRefs.set('acc-ms|ms-1', { accountId: 'acc-ms', remoteId: 'ms-1' })

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/messages/gm-1?format=full')) {
        return new Response(
          JSON.stringify({
            payload: {
              mimeType: 'multipart/related',
              parts: [
                {
                  mimeType: 'image/png',
                  headers: [{ name: 'Content-ID', value: '<logo@example.com>' }],
                  body: { attachmentId: 'att-png', size: 12 }
                },
                {
                  mimeType: 'image/svg+xml',
                  headers: [{ name: 'Content-ID', value: '<bad@example.com>' }],
                  body: { data: 'PHN2Zz48L3N2Zz4', size: 11 }
                }
              ]
            }
          })
        )
      }
      if (url.includes('/messages/gm-1/attachments/att-png')) {
        return new Response(JSON.stringify({ data: 'iVBORw0KGgo' }))
      }
      if (url.includes('/messages/ms-1/attachments?$select=')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'ms-att-1',
                contentId: 'photo@example.com',
                contentType: 'image/jpeg',
                size: 16,
                isInline: true
              }
            ]
          })
        )
      }
      if (url.includes('/messages/ms-1/attachments/ms-att-1')) {
        return new Response(JSON.stringify({ contentBytes: '/9j/4AAQSkZJRg==' }))
      }
      return new Response('not found', { status: 404 })
    })

    const gmailResolved = await resolveInlineImagesForThread(
      { id: 'acc-g', provider: 'gmail' } as never,
      'acc-g::th-1',
      [{ id: 'acc-g|gm-1', bodyHtml: '<img src="cid:logo@example.com"><img src="cid:bad@example.com">' }]
    )
    expect(gmailResolved).toHaveLength(1)
    expect(gmailResolved[0].bodyHtml).toContain('data:image/png;base64,iVBORw0KGgo=')
    expect(gmailResolved[0].bodyHtml).toContain('cid:bad@example.com')

    const msResolved = await resolveInlineImagesForThread(
      { id: 'acc-ms', provider: 'microsoft' } as never,
      'acc-ms::conv-1',
      [{ id: 'acc-ms|ms-1', bodyHtml: '<img src="cid:photo@example.com">' }]
    )
    expect(msResolved).toHaveLength(1)
    expect(msResolved[0].bodyHtml).toContain('data:image/jpeg;base64,/9j/4AAQSkZJRg==')
  })
})

describe('Android Google Calendar OAuth scope narrowing', () => {
  it('requests calendar.events and calendar.readonly instead of full calendar scope', () => {
    expect(GOOGLE_MAIL_AND_CALENDAR_SCOPES).toContain('https://www.googleapis.com/auth/calendar.events')
    expect(GOOGLE_MAIL_AND_CALENDAR_SCOPES).toContain('https://www.googleapis.com/auth/calendar.readonly')
    expect(GOOGLE_MAIL_AND_CALENDAR_SCOPES).not.toContain('https://www.googleapis.com/auth/calendar')

    expect(
      missingGooglePermissions(
        'openid email profile https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly'
      )
    ).toBe(false)
    // Legacy superset full calendar grant remains accepted
    expect(
      missingGooglePermissions(
        'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar'
      )
    ).toBe(false)
    // Missing calendar.events is flagged
    expect(
      missingGooglePermissions(
        'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.readonly'
      )
    ).toBe(true)
  })
})

describe('Recurring CalDAV delete guard from Android Companion', () => {
  it('detects recurring series in CalDAV .ics payloads', () => {
    const recurring = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:standup-1',
      'DTSTART:20260501T140000Z',
      'DTEND:20260501T143000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
      'SUMMARY:Standup',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')
    const single = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:oneoff-1',
      'DTSTART:20260501T140000Z',
      'DTEND:20260501T143000Z',
      'SUMMARY:Dentist',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')

    expect(icsContainsRecurringSeries(recurring, 'standup-1')).toBe(true)
    expect(icsContainsRecurringSeries(single, 'oneoff-1')).toBe(false)
  })

  it('refuses occurrence-scoped delete (HTTP 409 caldav_series_only) when a recurring CalDAV event has no seriesDateOf, unless allowSeriesDelete is confirmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-caldav-guard-'))
    const db = new GlassmailDB(dir)
    try {
      db.upsertAccount({
        id: 'acc-caldav',
        provider: 'imap',
        name: 'CalDAV',
        email: 'user@example.com',
        color: '#2563EB',
        icon: 'C',
        isEnabled: true,
        isDemo: false
      })
      const sharedUrl = 'https://cal.example.com/dav/standup.ics'
      // Row without |<timestamp> suffix (seriesDateOf === undefined) sharing caldavObjectUrl with another occurrence
      db.upsertCalendarEvent({
        id: 'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid',
        accountId: 'acc-caldav',
        calendarId: 'https://cal.example.com/dav/',
        calendarName: 'Work',
        remoteId: 'standup-uid',
        title: 'Weekly Standup',
        startAt: Date.UTC(2026, 4, 1, 14, 0),
        endAt: Date.UTC(2026, 4, 1, 14, 30),
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'caldav',
        readOnly: false,
        caldavObjectUrl: sharedUrl
      })
      db.upsertCalendarEvent({
        id: `acc-caldav|caldav|https://cal.example.com/dav/|standup-uid|${Date.UTC(2026, 4, 8, 14, 0)}`,
        accountId: 'acc-caldav',
        calendarId: 'https://cal.example.com/dav/',
        calendarName: 'Work',
        remoteId: 'standup-uid',
        title: 'Weekly Standup',
        startAt: Date.UTC(2026, 4, 8, 14, 0),
        endAt: Date.UTC(2026, 4, 8, 14, 30),
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'caldav',
        readOnly: false,
        caldavObjectUrl: sharedUrl
      })

      const secrets = { get: () => null, set: () => undefined, delete: () => undefined, has: () => false }
      const calendarManager = new CalendarManager(db, secrets as never)

      // Default mobile occurrence-scoped delete refuses instead of wiping the whole series
      const blocked = await calendarManager.deleteEvent(
        'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid',
        true
      )
      expect(blocked.ok).toBe(false)
      expect(blocked.code).toBe(CALDAV_SERIES_DELETE_ONLY_CODE)
      expect(db.countCalendarEventsByCalDavObjectUrl('acc-caldav', sharedUrl)).toBe(2)

      // Bridge translates caldav_series_only into HTTP 409, and honors explicit allowSeriesDelete: true
      const deleteSpy = vi
        .spyOn(calendarManager, 'deleteEvent')
        .mockResolvedValueOnce({ ok: false, code: CALDAV_SERIES_DELETE_ONLY_CODE, error: 'Repeating event' })
        .mockResolvedValueOnce({ ok: true })

      const bridge = new CompanionBridge(
        db,
        secrets as never,
        {} as never,
        () => undefined,
        calendarManager
      ) as unknown as {
        route(
          path: string,
          body: Record<string, unknown>,
          phone?: { deviceId?: string }
        ): Promise<{ status: number; body: Record<string, unknown> }>
      }

      const first = await bridge.route(
        '/calendar/delete',
        { eventId: 'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid', accountId: 'acc-caldav' },
        { deviceId: 'phone-1' }
      )
      expect(first.status).toBe(409)
      expect(first.body.code).toBe(CALDAV_SERIES_DELETE_ONLY_CODE)
      expect(deleteSpy).toHaveBeenNthCalledWith(
        1,
        'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid',
        true
      )

      const confirmed = await bridge.route(
        '/calendar/delete',
        {
          eventId: 'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid',
          accountId: 'acc-caldav',
          allowSeriesDelete: true
        },
        { deviceId: 'phone-1' }
      )
      expect(confirmed.status).toBe(200)
      expect(deleteSpy).toHaveBeenNthCalledWith(
        2,
        'acc-caldav|caldav|https://cal.example.com/dav/|standup-uid',
        false
      )
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
