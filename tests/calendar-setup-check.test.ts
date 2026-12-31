// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkAccountCalendar,
  mailPasswordCalendarHost,
  normalizeCalDavUrl,
  normalizeIcsFeedUrl,
  syncImapAccountCalendars,
  testCalDavConnection,
  testIcsFeedConnection
} from '../src/main/calendar/caldav-sync'
import { runOutgoingAndCalendarChecks, SETUP_CHECKS_TIMEOUT_MS } from '../src/main/mail/account-edit'
import { newCredentialDestinations } from '../src/main/security/ipc-input'
import type { SecretStore } from '../src/main/security/secrets'
import { EmptyAccountsWelcome } from '../src/renderer/src/components/EmptyAccountsWelcome'
import { AccountsTab } from '../src/renderer/src/components/settings/AccountsTab'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSecrets(map: Record<string, string>): SecretStore {
  return {
    get: (k: string) => map[k] ?? null,
    has: (k: string) => k in map
  } as unknown as SecretStore
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'imap-cal-1',
    provider: 'imap',
    name: 'Work',
    email: 'alex@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    isDemo: false,
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    smtpSecure: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

function setInputValue(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().includes(text))
}

function xmlResponse(xml: string, status = 207): Response {
  return new Response(xml, {
    status,
    headers: { 'content-type': 'application/xml; charset=utf-8' }
  })
}

const PRINCIPAL_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat>
      <d:prop>
        <d:current-user-principal><d:href>/dav/principals/alex/</d:href></d:current-user-principal>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`

const HOME_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/principals/alex/</d:href>
    <d:propstat>
      <d:prop>
        <c:calendar-home-set><d:href>/dav/calendars/alex/</d:href></c:calendar-home-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`

const CALENDARS_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alex/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alex/personal/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Personal</d:displayname>
        <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alex/work/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Work</d:displayname>
        <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/alex/tasks/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <d:displayname>Tasks Only</d:displayname>
        <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`

const EMPTY_CALENDARS_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/alex/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`

describe('calendar URL normalization, well-known discovery, and security rules', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes bare server names and paths without https:// while preserving scheme rejections and native confirmation rules', () => {
    expect(normalizeCalDavUrl('caldav.example.com')).toBe('https://caldav.example.com')
    expect(normalizeCalDavUrl('caldav.example.com/dav/user')).toBe('https://caldav.example.com/dav/user')
    expect(normalizeCalDavUrl('caldav.example.com:8443/dav')).toBe('https://caldav.example.com:8443/dav')
    expect(normalizeCalDavUrl('http://caldav.example.com')).toBe('http://caldav.example.com')
    expect(normalizeCalDavUrl('javascript:alert(1)')).toBe('javascript:alert(1)')
    expect(normalizeCalDavUrl('evil@good.example')).toBe('evil@good.example')
    expect(normalizeIcsFeedUrl('feeds.example.com/team.ics')).toBe('https://feeds.example.com/team.ics')
    expect(normalizeIcsFeedUrl('webcal://feeds.example.com/team.ics')).toBe('webcal://feeds.example.com/team.ics')

    // Native confirmation still detects bare calendar hosts on the mail domain
    expect(mailPasswordCalendarHost('imap.example.com', 'cal.example.com')).toBe('cal.example.com')
    expect(mailPasswordCalendarHost('imap.example.com', 'cal.example.com/dav/')).toBe('cal.example.com')
    // Fastmail stays on one domain without extra confirmation; iCloud crosses registrable domains (me.com -> icloud.com) so it asks once via native confirmation
    expect(mailPasswordCalendarHost('imap.fastmail.com', 'caldav.fastmail.com/dav/')).toBeNull()
    expect(mailPasswordCalendarHost('imap.mail.me.com', 'https://caldav.icloud.com')).toBe('caldav.icloud.com')
    // newCredentialDestinations detects bare calendar host changes
    const prev = makeAccount({ caldavUrl: 'https://cal.old.example/dav' })
    const next = makeAccount({ caldavUrl: 'cal.new.example/dav' })
    expect(newCredentialDestinations(prev, next)).toContain('calendar server cal.new.example')
  })

  it('discovers a bare server name via /.well-known/caldav, lists event calendars (ignoring VTODO-only), and accepts new accounts with 0 calendars', async () => {
    const requestedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        requestedUrls.push(url)
        if (url === 'https://example.com/.well-known/caldav') {
          return new Response(null, { status: 301, headers: { location: 'https://caldav.example.com/dav/' } })
        }
        if (url === 'https://caldav.example.com/dav/') {
          return xmlResponse(PRINCIPAL_XML)
        }
        if (url === 'https://caldav.example.com/dav/principals/alex/') {
          return xmlResponse(HOME_XML)
        }
        if (url === 'https://caldav.example.com/dav/calendars/alex/' && init?.method === 'PROPFIND') {
          return xmlResponse(CALENDARS_XML)
        }
        return new Response(null, { status: 404 })
      })
    )

    const acc = makeAccount({ caldavUrl: 'example.com' })
    const secrets = makeSecrets({ 'imap_pass:imap-cal-1': 'secret-pw' })
    const res = await testCalDavConnection(acc, secrets)
    expect(res).toEqual({
      ok: true,
      calendarCount: 2,
      calendarNames: ['Personal', 'Work'],
      normalizedUrl: 'https://example.com'
    })
    expect(requestedUrls[0]).toBe('https://example.com/.well-known/caldav')

    const check = await checkAccountCalendar(acc, secrets)
    expect(check).toEqual({
      part: 'calendar',
      status: 'ok',
      summary: 'Calendar connected: 2 calendars (Personal, Work)',
      calendars: ['Personal', 'Work']
    })

    // Empty new account (0 calendars under valid homeUrl) still succeeds cleanly
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.endsWith('/.well-known/caldav')) {
          return new Response(null, { status: 301, headers: { location: 'https://caldav.example.com/dav/' } })
        }
        if (url === 'https://caldav.example.com/dav/') return xmlResponse(PRINCIPAL_XML)
        if (url === 'https://caldav.example.com/dav/principals/alex/') return xmlResponse(HOME_XML)
        if (url === 'https://caldav.example.com/dav/calendars/alex/') return xmlResponse(EMPTY_CALENDARS_XML)
        return new Response(null, { status: 404 })
      })
    )
    const emptyCheck = await checkAccountCalendar(acc, secrets)
    expect(emptyCheck.status).toBe('ok')
    expect(emptyCheck.summary).toContain('no calendars yet')
    expect(emptyCheck.summary).toContain('create one')
  })

  it('reports clear plain-English errors for rejected passwords, disallowed http:// URLs, cross-domain redirects, and missing calendar passwords', async () => {
    const secrets = makeSecrets({ 'imap_pass:imap-cal-1': 'wrong-pw' })

    // 1. Cleartext http:// non-loopback rejected before any network call
    const httpFetch = vi.fn()
    vi.stubGlobal('fetch', httpFetch)
    const httpRes = await testCalDavConnection(makeAccount({ caldavUrl: 'http://caldav.example.com' }), secrets)
    expect(httpRes.ok).toBe(false)
    expect(httpFetch).not.toHaveBeenCalled()

    // 2a. Misspelled cross-domain CalDAV looks up the server name FIRST and names the server without asking for a calendar password
    const typoRes = await testCalDavConnection(
      makeAccount({ imapHost: 'imap.fastmail.com', caldavUrl: 'caldav.fastmial.com' }),
      secrets,
      { lookupHost: async (host) => (host === 'imap.fastmail.com' ? 'found' : 'not-found') }
    )
    expect(typoRes.ok).toBe(false)
    if (!typoRes.ok) {
      expect(typoRes.error).toContain('caldav.fastmial.com')
      expect(typoRes.error).toContain('could not be found')
      expect(typoRes.error).not.toContain('calendar password')
    }
    expect(httpFetch).not.toHaveBeenCalled()

    // 2a-offline. When the computer is offline (both calendar and mail servers fail to resolve),
    // do not falsely claim the calendar address is misspelled.
    const offlineRes = await testCalDavConnection(
      makeAccount({ imapHost: 'imap.example.com', caldavUrl: 'https://dav.other.net/' }),
      secrets,
      { lookupHost: async () => 'not-found' }
    )
    expect(offlineRes.ok).toBe(false)
    if (!offlineRes.ok) {
      expect(offlineRes.error).not.toContain('Check the spelling')
      expect(offlineRes.error).toContain('different provider')
      expect(offlineRes.error).toContain('calendar password')
    }
    expect(httpFetch).not.toHaveBeenCalled()

    // 2b. Existing cross-domain CalDAV without caldav_pass names the server, explains it is another provider, asks for a calendar password, and never sends mail password
    const crossRes = await testCalDavConnection(
      makeAccount({ imapHost: 'imap.example.com', caldavUrl: 'https://dav.other.net/' }),
      secrets,
      { lookupHost: async () => 'found' }
    )
    expect(crossRes.ok).toBe(false)
    if (!crossRes.ok) {
      expect(crossRes.error).toContain('dav.other.net')
      expect(crossRes.error).toContain('different provider')
      expect(crossRes.error).toContain('calendar password')
    }
    expect(httpFetch).not.toHaveBeenCalled()

    // 3. 401/403 from server reports clear username/password message
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401, statusText: 'Unauthorized' })))
    const authRes = await testCalDavConnection(makeAccount({ caldavUrl: 'https://caldav.example.com/' }), secrets)
    expect(authRes.ok).toBe(false)
    if (!authRes.ok) expect(authRes.error).toContain('username or password was not accepted')

    // 4. /.well-known/caldav redirect to another domain is refused within address rules
    const redirectCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        redirectCalls.push(url)
        if (url.endsWith('/.well-known/caldav')) {
          return new Response(null, { status: 301, headers: { location: 'https://attacker.net/dav/' } })
        }
        return new Response(null, { status: 404 })
      })
    )
    const redirRes = await testCalDavConnection(makeAccount({ caldavUrl: 'example.com' }), secrets)
    expect(redirRes.ok).toBe(false)
    expect(redirectCalls.every((u) => new URL(u).hostname.endsWith('example.com'))).toBe(true)

    // 5. iCloud preset reuses imap_pass via KNOWN_CALENDAR_HOSTS
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.endsWith('/.well-known/caldav')) {
          return new Response(null, { status: 301, headers: { location: 'https://caldav.icloud.com/dav/' } })
        }
        if (url === 'https://caldav.icloud.com/dav/') return xmlResponse(PRINCIPAL_XML)
        if (url === 'https://caldav.icloud.com/dav/principals/alex/') return xmlResponse(HOME_XML)
        if (url === 'https://caldav.icloud.com/dav/calendars/alex/') return xmlResponse(CALENDARS_XML)
        return new Response(null, { status: 404 })
      })
    )
    const icloudRes = await testCalDavConnection(
      makeAccount({ imapHost: 'imap.mail.me.com', caldavUrl: 'https://caldav.icloud.com' }),
      makeSecrets({ 'imap_pass:imap-cal-1': 'apple-app-pw' })
    )
    expect(icloudRes.ok).toBe(true)
    if (icloudRes.ok) expect(icloudRes.calendarNames).toEqual(['Personal', 'Work'])
  })

  it('checks ICS calendar feeds using the shared loader and rejects non-ICS or private addresses', async () => {
    const sampleFeed = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Team Schedule',
      'BEGIN:VEVENT',
      'UID:ev-1@example.com',
      'DTSTART:20270105T090000Z',
      'DTEND:20270105T100000Z',
      'SUMMARY:Standup',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')

    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        calls.push(url)
        return new Response(sampleFeed, { status: 200 })
      })
    )

    const okFeed = await testIcsFeedConnection('feeds.example.com/team.ics')
    expect(okFeed).toEqual({
      ok: true,
      calendarName: 'Team Schedule',
      eventCount: 1,
      normalizedUrl: 'https://feeds.example.com/team.ics'
    })
    expect(calls).toEqual(['https://feeds.example.com/team.ics'])

    // Rejects loopback/private and cleartext http:// without fetching
    const beforeCalls = calls.length
    const badPrivate = await testIcsFeedConnection('https://127.0.0.1/team.ics')
    expect(badPrivate.ok).toBe(false)
    const badHttp = await testIcsFeedConnection('http://feeds.example.com/team.ics')
    expect(badHttp.ok).toBe(false)
    expect(calls.length).toBe(beforeCalls)

    // Rejects HTML login page masquerading as an ICS feed
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html><body>Sign in</body></html>', { status: 200 })))
    const htmlRes = await testIcsFeedConnection('https://feeds.example.com/login')
    expect(htmlRes.ok).toBe(false)
    if (!htmlRes.ok) expect(htmlRes.error).toContain('.ics')
  })

  it('runs sending and calendar checks side by side within the shared timeout and reports local calendar when omitted', async () => {
    const events: string[] = []
    let releaseSmtp!: () => void
    let releaseCal!: () => void
    let seenSmtpTimeout: number | undefined
    let seenCalTimeout: number | undefined

    const runPromise = runOutgoingAndCalendarChecks({
      account: makeAccount({ caldavUrl: 'https://caldav.example.com/dav/' }),
      smtpPass: 'pw',
      secrets: makeSecrets({ 'imap_pass:imap-cal-1': 'pw' }),
      verifySmtp: async (_s, _p, _h, timeoutMs) => {
        seenSmtpTimeout = timeoutMs
        events.push('smtp-start')
        await new Promise<void>((r) => {
          releaseSmtp = r
        })
        events.push('smtp-end')
        return { ok: true as const }
      },
      testCalDav: async (_a, _s, opts) => {
        seenCalTimeout = opts?.timeoutMs
        events.push('cal-start')
        await new Promise<void>((r) => {
          releaseCal = r
        })
        events.push('cal-end')
        return { ok: true as const, calendarCount: 3, calendarNames: ['Personal', 'Work', 'Holidays'] }
      }
    })

    // Both checks start before either resolves (true parallel execution)
    await Promise.resolve()
    expect(events).toEqual(['smtp-start', 'cal-start'])
    expect(seenSmtpTimeout).toBe(SETUP_CHECKS_TIMEOUT_MS)
    expect(seenCalTimeout).toBe(SETUP_CHECKS_TIMEOUT_MS)
    expect(SETUP_CHECKS_TIMEOUT_MS).toBeLessThanOrEqual(30_000)

    releaseCal()
    releaseSmtp()
    const result = await runPromise
    expect(result.outgoingCheck).toEqual({ part: 'outgoing', status: 'ok', summary: 'Sending works' })
    expect(result.calendarCheck).toEqual({
      part: 'calendar',
      status: 'ok',
      summary: 'Calendar connected: 3 calendars (Personal, Work, Holidays)',
      calendars: ['Personal', 'Work', 'Holidays']
    })

    // Account with no calendar address says its calendar is kept on this computer
    const localOnly = await runOutgoingAndCalendarChecks({
      account: makeAccount({ caldavUrl: undefined, icsFeedUrl: undefined }),
      smtpPass: 'pw',
      secrets: makeSecrets({ 'imap_pass:imap-cal-1': 'pw' }),
      verifySmtp: async () => ({ ok: true as const })
    })
    expect(localOnly.calendarCheck).toEqual({
      part: 'calendar',
      status: 'local',
      summary: 'Calendar is kept on this computer'
    })
  })
})

describe('UI: 3-check result list, Edit link on calendar failure, local calendar copy, and long address end-scrolling', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('shows the 3-check result list on Welcome when calendar fails while mail works, and links directly to Edit account settings', async () => {
    const openSettings = vi.fn()
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      addImapAccount: vi.fn().mockResolvedValue({
        ok: true,
        accountId: 'imap-fast-1',
        calendarError: 'The calendar username or password was not accepted. Check your calendar password or app password.',
        checks: [
          { part: 'incoming', status: 'ok', summary: 'Mail arrives' },
          { part: 'outgoing', status: 'ok', summary: 'Sending works' },
          {
            part: 'calendar',
            status: 'error',
            summary: 'The calendar username or password was not accepted. Check your calendar password or app password.'
          }
        ]
      })
    }
    useAppStore.setState({
      accounts: [],
      settings: {} as AppSettings,
      openSettings,
      refreshAll,
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'jordan@fastmail.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'mail-only-pw'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    // Welcome stays held open to display the 3-check result list
    expect(useAddAccountDraft.getState().holdWelcome).toBe(true)
    const resultCard = container.querySelector('[data-testid="account-connection-result"]')!
    expect(resultCard).not.toBeNull()
    expect(resultCard.textContent).toContain('Mail arrives')
    expect(resultCard.textContent).toContain('Sending works')
    expect(resultCard.textContent).toContain('The calendar username or password was not accepted')

    const editBtn = findButton(resultCard as HTMLElement, 'Edit account settings')!
    expect(editBtn).toBeDefined()
    await act(async () => editBtn.click())
    expect(useAddAccountDraft.getState().holdWelcome).toBe(false)
    expect(openSettings).toHaveBeenCalledWith('accounts', null, 'imap-fast-1')
  })

  it('shows local-calendar copy when no calendar address is set, reports found calendars after editing, and keeps the end of long addresses visible', async () => {
    const localAcc = makeAccount({ id: 'imap-local', caldavUrl: undefined, icsFeedUrl: undefined })
    const editAccount = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        failedPart: 'calendar',
        canSaveAnyway: true,
        error: 'Calendar address (CalDAV): No calendar service was found at this address.',
        saveAnywayWarning: 'If you save anyway, your mail will keep working, but this account’s calendar will not sync.',
        checks: [
          {
            part: 'calendar',
            status: 'error',
            summary: 'No calendar service was found at this address. Check the calendar address (CalDAV) from your mail provider.'
          }
        ]
      })
      .mockResolvedValueOnce({
        ok: true,
        checks: [
          {
            part: 'calendar',
            status: 'ok',
            summary: 'Calendar connected: 3 calendars (Personal, Work, Holidays)',
            calendars: ['Personal', 'Work', 'Holidays']
          }
        ]
      })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      editAccount,
      getContactCount: vi.fn().mockResolvedValue(0)
    }
    const showToast = vi.fn()

    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: {} as AppSettings,
          setDraft: vi.fn(),
          accounts: [localAcc],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast
        })
      )
    )

    // Connected IMAP account without a calendar address states it is kept on this computer
    expect(container.textContent).toContain('Calendar kept on this computer')

    // Open Edit for this account -> shows local calendar note while both calendar fields are blank
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Edit alex@example.com"]')!.click())
    const form = container.querySelector('[data-testid="edit-account-form"]') as HTMLFormElement
    expect(form.querySelector('[data-testid="local-calendar-note"]')?.textContent).toContain('kept on this computer')
    // No calendar password is stored yet, so placeholder must NOT say "Leave empty to keep the current one"
    const calPassInput = form.querySelector<HTMLInputElement>('input[aria-label="Calendar password"]')!
    expect(calPassInput.placeholder).toBe('Same as mail if blank')

    // Typing/pasting a long calendar URL scrolls the input to show its end
    const calInput = form.querySelector<HTMLInputElement>('input[aria-label="Calendar address (CalDAV)"]')!
    Object.defineProperty(calInput, 'scrollWidth', { configurable: true, value: 920 })
    const longUrl = 'https://caldav.example.com/dav/calendars/user/alex@example.com/personal-work-schedule/'
    await act(async () => {
      setInputValue(calInput, longUrl)
      calInput.dispatchEvent(new Event('blur', { bubbles: true }))
    })
    expect(calInput.scrollLeft).toBe(920)
    // Helper note stays mounted while typing so Save / Connect buttons never shift
    expect(form.querySelector('[data-testid="local-calendar-note"]')).not.toBeNull()

    // First save fails -> shows check list error on the form right away
    await act(async () => form.requestSubmit())
    expect(form.querySelector('[data-testid="account-check-calendar"]')?.textContent).toContain(
      'No calendar service was found at this address'
    )

    // Second save succeeds -> displays the calendars found
    await act(async () => form.requestSubmit())
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Calendar connected: 3 calendars (Personal, Work, Holidays)'))
    expect(container.querySelector('[data-testid="edit-account-saved-checks"]')?.textContent).toContain(
      'Calendar connected: 3 calendars (Personal, Work, Holidays)'
    )

    // When a calendar password IS stored, Edit shows "Leave empty to keep the current one"
    const storedPassAcc = makeAccount({ id: 'imap-stored-cal', email: 'stored@example.com', caldavUrl: 'https://cal.example.com', hasCaldavPassword: true })
    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: {} as AppSettings,
          setDraft: vi.fn(),
          accounts: [storedPassAcc],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast
        })
      )
    )
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Edit stored@example.com"]')!.click())
    const storedPassForm = container.querySelector('[data-testid="edit-account-form"]') as HTMLFormElement
    expect(storedPassForm.querySelector<HTMLInputElement>('input[aria-label="Calendar password"]')?.placeholder).toBe(
      'Leave empty to keep the current one'
    )
  })

  it('syncImapAccountCalendars reports plain-English DNS/cross-provider errors without network lookups or raw CalDAV credentials missing text', async () => {
    const res = await syncImapAccountCalendars(
      makeAccount({
        imapHost: 'imap.example.com',
        caldavUrl: 'https://cal.definitely-does-not-exist.invalid/'
      }),
      makeSecrets({ 'imap_pass:imap-cal-1': 'mail-pw' }),
      {} as never,
      { lookupHost: async (host) => (host === 'imap.example.com' ? 'found' : 'not-found') }
    )
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0].error).toContain('cal.definitely-does-not-exist.invalid')
    expect(res.errors[0].error).toContain('could not be found')
    expect(res.errors[0].error).not.toContain('CalDAV credentials missing')

    // Offline (mail host also fails DNS): do not blame spelling of a valid calendar host
    const offline = await syncImapAccountCalendars(
      makeAccount({
        imapHost: 'imap.example.com',
        caldavUrl: 'https://dav.other.net/'
      }),
      makeSecrets({ 'imap_pass:imap-cal-1': 'mail-pw' }),
      {} as never,
      { lookupHost: async () => 'not-found' }
    )
    expect(offline.errors).toHaveLength(1)
    expect(offline.errors[0].error).not.toContain('Check the spelling')
    expect(offline.errors[0].error).not.toContain('CalDAV credentials missing')
    expect(offline.errors[0].error).toContain('different provider')
  })
})
