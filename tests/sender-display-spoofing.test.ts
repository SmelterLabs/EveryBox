import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { domainToASCII } from 'url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { cleanEmailAddress, detectScamWarning, stripHiddenCharacters } from '../packages/shared/src/classifier'
import { GlassmailDB } from '../src/main/db/database'
import { AIDraftCard } from '../src/renderer/src/components/AIDraftCard'
import { displayFileName } from '../src/renderer/src/utils/displayText'
import type { Account, Message, ThreadDetail } from '../src/shared/types'

const RLO = '\u202e'
const ZWSP = '\u200b'
const CYRILLIC_A = '\u0430'
const GREEK_O = '\u03bf'

describe('internationalised sender domains', () => {
  it('warns when the domain arrives already decoded to Unicode', () => {
    const warning = detectScamWarning({ name: 'Service', email: `service@p${CYRILLIC_A}ypal.com` }, 'Hello')
    expect(warning).toBe(
      'Sender uses an internationalized punycode domain (xn--pypal-4ve.com), which can mimic a trusted address.'
    )
  })

  it('still warns when the domain arrives in its xn-- form', () => {
    expect(detectScamWarning({ name: 'Service', email: 'service@xn--pypal-4ve.com' }, 'Hello')).toContain(
      'xn--pypal-4ve.com'
    )
  })

  it('names the ASCII form of the domain when a brand name is sent from a look-alike domain', () => {
    expect(detectScamWarning({ name: 'PayPal', email: `service@p${CYRILLIC_A}ypal.com` }, 'Hello')).toBe(
      'Sender name mentions "paypal" but was sent from xn--pypal-4ve.com. Verify before clicking links.'
    )
  })

  it('warns for any non-ASCII label, including full-width Latin letters', () => {
    expect(detectScamWarning({ name: 'x', email: 'a@\uff50aypal.example' }, '')).toMatch(/punycode domain \(xn--/)
    expect(detectScamWarning({ name: 'x', email: `a@mail.b\u00fccher.example` }, '')).toContain('(mail.xn--bcher-kva.example)')
  })

  it('converts each label exactly as the platform IDNA converter does', () => {
    for (const domain of [`p${CYRILLIC_A}ypal.com`, 'b\u00fccher.example', '\u4f8b\u3048.example', 'mail.m\u00fcnchen.example']) {
      expect(cleanEmailAddress({ name: '', email: `a@${domain}` }).email).toBe(`a@${domainToASCII(domain)}`)
    }
  })

  it('leaves ASCII addresses exactly as they were', () => {
    expect(cleanEmailAddress({ name: 'Jane', email: 'Jane.Doe@Example.COM' })).toEqual({
      name: 'Jane',
      email: 'Jane.Doe@Example.COM'
    })
    expect(detectScamWarning({ name: 'Jane', email: 'jane@example.com' }, 'Hello')).toBeUndefined()
  })

  it('a hidden character in the domain cannot make it read as a trusted one', () => {
    const cleaned = cleanEmailAddress({ name: '', email: `a@pay${ZWSP}pal.com` }).email
    expect(cleaned).not.toBe('a@paypal.com')
    expect(cleaned).toMatch(/^a@xn--/)
    expect(detectScamWarning({ name: 'PayPal', email: `a@pay${ZWSP}pal.com` }, '')).toContain('xn--')
  })

  it('finishes quickly on an overlong hostile domain', () => {
    const domain = '\u00e9\u4f8b'.repeat(50_000) + '.example'
    const started = Date.now()
    cleanEmailAddress({ name: '', email: `a@${domain}` })
    expect(detectScamWarning({ name: 'x', email: `a@${domain}` }, '')).toBeDefined()
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('brand names written with look-alike or invisible characters', () => {
  it.each([
    ['Cyrillic letter', `P${CYRILLIC_A}yPal Security`],
    ['zero-width space', `Pay${ZWSP}Pal Security`],
    ['word joiner', 'Pay\u2060Pal'],
    ['byte order mark', 'Pay\ufeffPal'],
    ['full-width letters', '\uff30\uff41\uff59\uff30\uff41\uff4c'],
    ['Greek letter', `G${GREEK_O}${GREEK_O}gle`],
    ['Cyrillic capitals', '\u0410\u0420\u0420LE'],
    ['soft hyphen', 'Ama\u00adzon']
  ])('warns for a name with a %s', (_label, name) => {
    expect(detectScamWarning({ name, email: 'alerts@account-review.example' }, 'Hello')).toMatch(
      /^Sender name mentions "(paypal|google|apple|amazon)" but was sent from account-review\.example\./
    )
  })

  it('keeps the existing warning text for a plain brand name', () => {
    expect(detectScamWarning({ name: 'PayPal', email: 'alerts@account-review.example' }, '')).toBe(
      'Sender name mentions "paypal" but was sent from account-review.example. Verify before clicking links.'
    )
  })

  it('does not warn when a look-alike name comes from the brand domain itself', () => {
    expect(detectScamWarning({ name: `P${CYRILLIC_A}yPal`, email: 'service@paypal.com' }, '')).toBeUndefined()
  })

  it('does not warn for an ordinary non-Latin name', () => {
    expect(detectScamWarning({ name: '\u0418\u0432\u0430\u043d \u041f\u0435\u0442\u0440\u043e\u0432', email: 'ivan@example.com' }, '')).toBeUndefined()
  })
})

describe('text-direction and invisible characters in participants', () => {
  it('removes direction controls and invisible characters from names and addresses', () => {
    expect(cleanEmailAddress({ name: `PayPal Security ${RLO}`, email: `moc.lapyap${RLO}@security.example` })).toEqual({
      name: 'PayPal Security ',
      email: 'moc.lapyap@security.example'
    })
    expect(stripHiddenCharacters('a\u2066b\u2067c\u2068d\u2069e\u200ef\u200fg\u061ch\u034fi\u180bj')).toBe('abcdefghij')
  })

  it('keeps non-Latin names in full', () => {
    const names = ['\u0418\u0432\u0430\u043d \u041f\u0435\u0442\u0440\u043e\u0432', '\u5c71\u7530 \u592a\u90ce', '\u0645\u062d\u0645\u062f \u0639\u0644\u064a', '\u05d3\u05d5\u05d3 \u05db\u05d4\u05df']
    for (const name of names) expect(cleanEmailAddress({ name, email: 'a@example.com' }).name).toBe(name)
  })

  it('file names keep using the same stripper', () => {
    expect(displayFileName(`invoice${RLO}fdp.exe`)).toBe('invoicefdp.exe')
    expect(displayFileName('a\u3164b\uffa0c\ufe0fd')).toBe('abcd')
  })

  function account(): Account {
    return {
      id: 'acc-1',
      provider: 'imap',
      email: 'me@example.com',
      name: 'Me',
      color: '#000',
      icon: 'mail',
      enabled: true
    } as unknown as Account
  }

  function message(extra: Partial<Message>): Message {
    return {
      id: `m-${Math.random()}`,
      accountId: 'acc-1',
      threadId: 'acc-1|t-1',
      remoteId: '1',
      from: { name: 'Sender', email: 'sender@example.com' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Hello',
      snippet: '',
      bodyText: '',
      date: Date.now(),
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      ...extra
    } as Message
  }

  it('a stored message never keeps them, for any participant, in the thread or its messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-participants-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount(account())
    db.upsertMessageAndThread(
      message({
        from: { name: `PayPal Security ${RLO}`, email: `moc.lapyap${RLO}@p${CYRILLIC_A}ypal.com` },
        to: [{ name: `Me${ZWSP}`, email: 'me@example.com' }],
        cc: [{ name: `Copy\u2066`, email: 'copy@example.com' }],
        bcc: [{ name: `Hidden\u200f`, email: 'bcc@example.com' }]
      }),
      'r-1'
    )
    const detail = db.getThreadDetail('acc-1|t-1')!
    const stored = detail.messages[0]
    expect(stored.from).toEqual({ name: 'PayPal Security ', email: 'moc.lapyap@xn--pypal-4ve.com' })
    expect(stored.to[0].name).toBe('Me')
    expect(stored.cc[0].name).toBe('Copy')
    expect(stored.bcc[0].name).toBe('Hidden')
    expect(detail.latestFrom).toEqual(stored.from)
    expect(JSON.stringify(detail.participants)).not.toMatch(/[\u200b\u202e]/)
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('AI reply recipient strip', () => {
  it('isolates the sender name and address, and drops direction controls from mail stored earlier', () => {
    const latestMsg = {
      id: 'm-1',
      from: { name: `PayPal Security ${RLO}`, email: 'moc.lapyap@security.example' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Hello',
      bodyText: 'Hi',
      date: 0
    } as unknown as Message
    const thread = {
      id: 't-1',
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      subject: 'Hello',
      messages: [latestMsg],
      participants: [latestMsg.from],
      latestFrom: latestMsg.from
    } as unknown as ThreadDetail
    const noop = () => undefined
    const html = renderToStaticMarkup(
      createElement(AIDraftCard, {
        thread,
        latestMsg,
        settings: null,
        preDraft: null,
        loading: true,
        body: '',
        onBodyChange: noop,
        voiceProfiles: [],
        onSelectVoice: noop,
        onSend: noop,
        onOpenInComposer: noop,
        onRegenerate: noop,
        onDismiss: noop,
        onToggleAlwaysAutoDraft: noop,
        onExcludeSender: noop
      })
    )
    expect(html).toContain('<bdi>PayPal Security </bdi>')
    expect(html).toContain('&lt;<bdi>moc.lapyap@security.example</bdi>&gt;')
    expect(html).not.toContain(RLO)
  })
})
