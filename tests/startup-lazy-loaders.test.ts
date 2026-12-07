import { describe, expect, it } from 'vitest'
import {
  createCalendarClient,
  createGmailClient,
  createGoogleOAuth2Client,
  createOAuth2ApiClient,
  getGoogleCodeChallengeMethodS256
} from '../src/main/mail/google-apis'
import { getIcal } from '../src/main/calendar/ical-loader'

describe('lazy main-process dependency loaders', () => {
  it('constructs Google OAuth, Gmail, Calendar, and OAuth2 clients via subpath loaders', () => {
    const auth = createGoogleOAuth2Client('test-client-id', 'test-client-secret', 'http://127.0.0.1:12345/oauth2callback')
    expect(typeof auth.generateAuthUrl).toBe('function')
    expect(getGoogleCodeChallengeMethodS256()).toBe('S256')

    const gmail = createGmailClient(auth)
    expect(typeof gmail.users?.messages?.list).toBe('function')

    const calendar = createCalendarClient(auth)
    expect(typeof calendar.events?.list).toBe('function')

    const oauth2 = createOAuth2ApiClient(auth)
    expect(typeof oauth2.userinfo?.get).toBe('function')
  })

  it('loads ical.js lazily and parses VEVENTs', () => {
    const ical = getIcal()
    const jcal = ical.parse(
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:test-1\r\nDTSTART:20261206T150000Z\r\nSUMMARY:Test\r\nEND:VEVENT\r\nEND:VCALENDAR'
    )
    const comp = new ical.Component(jcal)
    expect(comp.getFirstSubcomponent('vevent')?.getFirstPropertyValue('summary')).toBe('Test')
  })
})
