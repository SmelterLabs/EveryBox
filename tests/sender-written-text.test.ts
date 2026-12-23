import { describe, expect, it } from 'vitest'
import { cleanEmailAddress, detectScamWarning, stripTrackingPixels } from '../packages/shared/src/classifier'
import { htmlToText } from '../packages/shared/src/html-text'
import { findOwnAnswerInThread } from '../packages/shared/src/invite-actions'
import { parseIcsInvite } from '../src/main/mail/classifier'
import { parseAddressList } from '../src/main/mail/gmail-sync'

const quick = (work: () => void): void => {
  const started = performance.now()
  work()
  expect(performance.now() - started).toBeLessThan(1000)
}

describe('text of an HTML email', () => {
  it.each([
    ['spaces inside pre', `<pre>${' '.repeat(199_000)}x</pre>`],
    ['tabs inside pre', `<pre>${'\t'.repeat(199_000)}x</pre>`],
    ['encoded spaces', `${'&#32;'.repeat(39_000)}x`],
    ['encoded tabs and line breaks', `${'&#9;&#10;'.repeat(20_000)}x`]
  ])('is read quickly with a long run of %s', (_name, html) => {
    quick(() => expect(htmlToText(html)).toBe('x'))
  })

  it('still drops blanks around line breaks and keeps paragraphs', () => {
    expect(htmlToText('<pre>a  \n  b\t\n\n\n\nc</pre>')).toBe('a\nb\n\nc')
    expect(htmlToText('<p>One  two</p><p>Three<br> four</p>')).toBe('One two\n\nThree\nfour')
  })
})

describe('scam warning', () => {
  const warn = (name: string, email: string) => detectScamWarning({ name, email }, 'Hello')

  it.each([
    ['Microsoft account team', 'account-security-team@outlook.com'],
    ['Microsoft', 'x@live.com'],
    ['Apple Support', 'x@icloud.com']
  ])('warns when %s writes from a mailbox anyone can open', (name, email) => {
    expect(warn(name, email)).toMatch(/^Sender name mentions/)
  })

  it('does not warn for the brand itself or for a person whose name only contains one', () => {
    expect(warn('Microsoft account team', 'account-security-noreply@accountprotection.microsoft.com')).toBeUndefined()
    expect(warn('Apple', 'no_reply@email.apple.com')).toBeUndefined()
    expect(warn('Jane Appleton', 'jane@icloud.com')).toBeUndefined()
  })

  it.each([
    ['Amazon.de', 'versandbestaetigung@amazon.de'],
    ['Amazon.co.uk', 'auto-confirm@amazon.co.uk'],
    ['Amazon.com.au', 'x@bounces.amazon.com.au'],
    ['Amazon.com.be', 'x@amazon.com.be'],
    ['PayPal', 'service@paypal.de'],
    ['Google', 'no-reply@google.de'],
    ['Chase', 'no.reply@chase.co.uk'],
    ['Apple', 'noreply@icloud.com'],
    ['Microsoft Outlook', 'no-reply@outlook.com'],
    ['Microsoft on behalf of your organization', 'msonlineservicesteam@microsoftonline.com'],
    ['Purchase Orders', 'orders@supplier.example'],
    ["Applebee's", 'offers@applebees.example'],
    ['Pinstripe Tailors', 'hello@tailors.example'],
    ['Amazonas Reisen', 'hello@reisen.example'],
    ['Appletree Cards', 'hello@cards.example'],
    ['Chase Peterson', 'chase@corp.example'],
    ['Chase M. O\u2019Neil', 'cmo@gmail.com'],
    ['Chase Mu\u00f1oz', 'chase@corp.example'],
    ['Peterson, Chase', 'chase@corp.example']
  ])('does not warn about ordinary mail from %s <%s>', (name, email) => {
    expect(warn(name, email)).toBeUndefined()
  })

  it.each([
    ['Amazon.de', 'x@amazon.de.example'],
    ['Amazon.de', 'x@amazon-de.de'],
    ['Amazon.de', 'x@myamazon.de'],
    // Endings where anyone can take any name, and one that is no country
    ['Amazon', 'x@amazon.com.de'],
    ['PayPal', 'x@paypal.com.be'],
    ['PayPal', 'x@paypal.co'],
    ['PayPal', 'x@paypal.me'],
    ['PayPal', 'x@paypal.zz'],
    ['PayPal', 'x@google.de'],
    ['PayPal', 'noreply@outlook.com'],
    ['Apple', 'noreply@outlook.com'],
    ['Apple', 'apple-noreply@icloud.com'],
    ['Chase', 'x@bank.example'],
    ['Chase Bank', 'x@bank.example'],
    ['Chase 0nline', 'x@bank.example'],
    ['Chase B-ank', 'x@bank.example'],
    ['Chase B\u00e0nk', 'x@bank.example'],
    ['Chase Fraud Alerts', 'x@bank.example'],
    ['Your Chase Account', 'x@bank.example'],
    ['ChaseBank', 'x@bank.example'],
    ['ChaseBank Alarms', 'x@bank.example'],
    ['AppleSupport', 'x@help.example'],
    ['applesupport', 'x@help.example'],
    ['APPLE-ID', 'x@help.example'],
    ['Amazon2', 'x@help.example'],
    ['PayPalSecurity', 'x@help.example'],
    ['mypaypal', 'x@help.example'],
    ['AmazonCustomerService', 'x@help.example'],
    ['AppleIDSupport', 'x@help.example'],
    ['ChaseOnlineBanking', 'x@help.example'],
    ['StripeBillingTeam', 'x@help.example'],
    ['SecureChaseAlerts', 'x@help.example'],
    ['Chase', 'alerts@chase.ru'],
    ['Coinbase Support', 'alerts@coinbase.lv'],
    ['Stripe', 'x@stripe.de']
  ])('still warns about %s <%s>', (name, email) => {
    expect(warn(name, email)).toMatch(/^Sender name mentions/)
  })

  it.each(['service@paypal.com@attacker.example', '"service@paypal.com@"@attacker.example', '"a@paypal.com@x"@attacker.example'])(
    'reads the real domain of %s',
    (email) => {
      expect(warn('PayPal', email)).toContain('attacker.example')
      expect(warn('Pat', email)).toMatch(/more than one @/)
    }
  )

  it('sees a look-alike domain behind a second @', () => {
    expect(warn('Service', '"a@b"@xn--pypal-4ve.com')).toContain('xn--pypal-4ve.com')
  })

  it.each(['PayPaI Security', 'Goog1e', 'Bank  of America', 'Arnazon', 'C0inbase', 'MlCROSOFT', 'App|e'])(
    'reads %s as it looks',
    (name) => {
      expect(warn(name, 'alerts@account-review.example')).toMatch(/^Sender name mentions/)
    }
  )

  it('does not warn for ordinary names', () => {
    for (const name of ['Bill Lin', 'Arnold Barnes', 'Illinois Office', '101 Oil Co', 'Applied Labs']) {
      expect(warn(name, 'hello@example.com')).toBeUndefined()
    }
  })
})

describe('a very long sender domain', () => {
  it.each([
    ['hidden characters', `security@paypal.com${'\u200b'.repeat(250)}`],
    ['very many hidden characters', `security@paypal.com${'\u200b'.repeat(50_000)}`]
  ])('cannot read as a trusted one through %s', (_name, email) => {
    quick(() => {
      const shown = cleanEmailAddress({ name: '', email }).email
      expect(shown).not.toMatch(/[^\x21-\x7e]/)
      expect(shown).not.toBe('security@paypal.com')
      const warning = detectScamWarning({ name: 'Pat', email }, 'Hello')
      expect(warning).toBeDefined()
      expect(warning).not.toMatch(/[^\x20-\x7e]/)
    })
  })

  it('keeps a real address whose readable form is longer than its network form', () => {
    const domain = `${'\u{1f600}'.repeat(50)}.${'\u{1f601}'.repeat(50)}.${'\u{1f602}'.repeat(50)}.example.com`
    expect(domain.length).toBeGreaterThan(253)
    const shown = cleanEmailAddress({ name: '', email: `jane@${domain}` }).email
    expect(shown).toMatch(/^jane@xn--[a-z0-9-]+\.xn--[a-z0-9-]+\.xn--[a-z0-9-]+\.example\.com$/)
  })
})

describe('tracking pixels', () => {
  const url = 'https://collector.example/p?u=1'
  it.each([
    ['a > inside a quoted value', `<img alt=">" src="${url}" width="1" height="1">`],
    ['a < inside a quoted value', `<img alt='<b' src="${url}" width=1 height=1>`],
    ['a decoy data-src', `<img data-src="cid:x" src="${url}" width="1" height="1">`],
    ['decoy data-width and data-height', `<img data-width="600" data-height="400" src="${url}" width="1" height="1">`],
    ['an encoded address', '<img src="https:&#47;&#47;collector.example/p?u=1" width="1" height="1">'],
    ['an address broken over lines', '<img src="ht\ntps://collector.example/p?u=1" width="1" height="1">'],
    ['only a srcset', `<img srcset="${url} 1x" width="1" height="1">`],
    ['a repeated attribute', `<img width="1" height="1" src="${url}" width="600" src="cid:x">`],
    ['the old name of the element', `<image src="${url}" width="1" height="1">`],
    ['a slash after the name', `<img/src="${url}"/width="1"/height="1">`],
    ['a size with a unit', `<img src="${url}" width="1px;" height="1 ">`]
  ])('are removed with %s', (_name, tag) => {
    expect(stripTrackingPixels(`<p>Hi</p>${tag}<p>Bye</p>`)).toEqual({ html: '<p>Hi</p><p>Bye</p>', trackersBlocked: 1 })
  })

  it('leaves ordinary pictures and text alone', () => {
    const html =
      `<img alt="a > b" src="https://shop.example/photo.jpg" width="600"><img src="cid:logo" width="1" height="1">` +
      `<img src="https://shop.example/bar.png" width="10%"><p title="<img">x</p><img alt=5" src="https://shop.example/a.png">` +
      `<img src="https://cdn.example/assets/spacer.gif" width="1" height="1"><imgx src="${url}" width="1">`
    expect(stripTrackingPixels(html)).toEqual({ html, trackersBlocked: 0 })
  })

  it.each([
    ['unclosed tags', '<img '.repeat(200_000)],
    ['unclosed quotes', '<img src="'.repeat(150_001)],
    ['mixed quotes', `<img a="'`.repeat(150_001)],
    ['very many attributes', `<img ${'a=1 '.repeat(300_000)}>`]
  ])('stays quick with %s', (_name, html) => {
    quick(() => expect(stripTrackingPixels(html).html.length).toBeGreaterThan(0))
  })
})

describe('From and To lines of Gmail messages', () => {
  it.each([
    ['"PayPal <service@paypal.com@" <x@evil.example>', 'PayPal <service@paypal.com@', 'x@evil.example'],
    ['x@evil.example (<service@paypal.com>)', 'x', 'x@evil.example'],
    ['<x@evil.example> (PayPal <service@paypal.com>)', 'x@evil.example', 'x@evil.example'],
    ['"Lee \\"Pat\\", Jr" <pat@example.org>', 'Lee "Pat", Jr', 'pat@example.org'],
    ['Pat Lee <pat@example.org>', 'Pat Lee', 'pat@example.org'],
    ['"pat lee"@example.org', '"pat lee"', '"pat lee"@example.org'],
    ['pat@example.org', 'pat', 'pat@example.org'],
    ['"Pat <pat@example.org>', 'Pat', 'pat@example.org'],
    ['Sad :( <a@b.example>', 'Sad :(', 'a@b.example'],
    ['Pat (work) :( <pat@example.org>', 'Pat (work) :(', 'pat@example.org']
  ])('reads %s', (raw, name, email) => {
    expect(parseAddressList(raw)).toEqual([{ name, email }])
  })

  it('stays quick with long blanks and brackets', () => {
    quick(() => {
      parseAddressList(`a${' '.repeat(200_000)}"b" <x@example.com>`)
      parseAddressList('<'.repeat(200_000))
      parseAddressList('('.repeat(200_000))
    })
  })
})

describe("the person's own answer to a meeting", () => {
  const base = { date: 2, subject: 'Accepted: Budget review', from: { name: 'Me', email: 'me@example.com' }, isSent: false }
  const answer = (over: object) => findOwnAnswerInThread([{ ...base, ...over }], { uid: 'u' }, 1, 'me@example.com')

  it('is not taken from a message that only names their address', () => {
    expect(answer({})).toBeUndefined()
    expect(answer({ senderVerified: false })).toBeUndefined()
  })

  it('is taken from sent mail and from a verified copy', () => {
    expect(answer({ isSent: true })).toBe('ACCEPTED')
    expect(answer({ senderVerified: true })).toBe('ACCEPTED')
  })

  const ics = (method: string) =>
    [
      'BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`, 'BEGIN:VEVENT', 'UID:u@example.org', 'SUMMARY:Lunch',
      'DTSTART:20270105T120000Z', 'DTEND:20270105T130000Z', 'ORGANIZER:mailto:boss@example.org',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com', 'END:VEVENT', 'END:VCALENDAR'
    ].join('\r\n')

  it('is not taken from what an invitation says about them', () => {
    expect(parseIcsInvite(ics('REQUEST'), 'me@example.com')?.status).toBe('NEEDS-ACTION')
    expect(parseIcsInvite(ics('REPLY'), 'me@example.com')?.status).toBe('ACCEPTED')
  })
})
