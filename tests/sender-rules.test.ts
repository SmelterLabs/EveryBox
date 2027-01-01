import { describe, expect, it } from 'vitest'
import { isSharedMailDomain } from '../packages/shared/src/domains'
import {
  decideSender,
  judgedKeys,
  parseSenderRules,
  rememberJudged,
  senderRuleChange,
  senderScope,
  sortArrivedMail,
  spamNotice,
  undoSenderRuleChange,
  type ArrivedMessage,
  type SenderRule
} from '../packages/shared/src/sender-rules'

const ME = ['me@work.example', 'me@gmail.com']
const block = (sender: string, extra: Partial<SenderRule> = {}): SenderRule => ({ sender, action: 'block', since: 100, ...extra })
const allow = (sender: string, extra: Partial<SenderRule> = {}): SenderRule => ({ sender, action: 'allow', since: 100, ...extra })
const mail = (email: string, extra: Partial<ArrivedMessage> = {}): ArrivedMessage => ({
  id: email,
  key: `<${email}>`,
  email,
  verified: true,
  receivedAt: 200,
  folderRole: 'inbox',
  own: false,
  ...extra
})
const never = (): boolean => false

describe('who a decision is about', () => {
  it('is the whole company, whatever sub-domain it wrote from', () => {
    expect(senderScope('Deals@News.Shop.example', ME)).toBe('shop.example')
    expect(senderScope('a@mail.shop.co.uk', ME)).toBe('shop.co.uk')
  })

  it.each([
    'someone@gmail.com',
    'someone@yahoo.co.uk',
    'someone@hotmail.fr',
    'someone@comcast.net',
    'writer@substack.com',
    'x@tenant.onmicrosoft.com',
    'x@bounce.sendgrid.net'
  ])('is one address where others write from the same domain: %s', (email) => {
    expect(senderScope(email, [])).toBe(email)
  })

  it('never covers the person, and one colleague is not the whole company', () => {
    expect(senderScope('ME@work.example', ME)).toBeUndefined()
    expect(senderScope('pat@mail.work.example', ME)).toBe('pat@mail.work.example')
  })

  it('is nobody without an address', () => {
    expect(senderScope('', ME)).toBeUndefined()
    expect(senderScope('Just a name', ME)).toBeUndefined()
  })

  it('does not take a company for a mail service because of its name', () => {
    expect(isSharedMailDomain('notgmail.com')).toBe(false)
    expect(isSharedMailDomain('live.example')).toBe(false)
  })
})

describe('marking mail', () => {
  it('replaces the earlier decision about the sender', () => {
    const blocked = decideSender([], { email: 'a@shop.example', verified: true }, true, ME, 5)
    expect(blocked).toEqual([{ sender: 'shop.example', action: 'block', since: 5 }])
    expect(decideSender(blocked, { email: 'b@news.shop.example', verified: true }, false, ME, 6)).toEqual([
      { sender: 'shop.example', action: 'allow', since: 6 }
    ])
  })

  it('blocks only forgeries when the message was one, without lifting a full block', () => {
    const forged = { email: 'service@bank.example', verified: false }
    expect(decideSender([], forged, true, ME, 5)).toEqual([block('bank.example', { forgedOnly: true, since: 5 })])
    expect(decideSender([block('bank.example')], forged, true, ME, 5)).toEqual([block('bank.example', { since: 5 })])
  })

  it('changes nothing for mail in the person’s own name', () => {
    expect(decideSender([], { email: 'me@gmail.com', verified: false }, true, ME, 5)).toEqual([])
  })

  it('takes back exactly what it changed, and not a later decision', () => {
    const before = [allow('shop.example'), block('other.example')]
    const after = decideSender(before, { email: 'a@shop.example', verified: true }, true, ME, 5)
    const change = senderRuleChange(before, after)
    expect(undoSenderRuleChange([...after, block('new.example')], change)).toEqual([
      allow('shop.example'),
      block('other.example'),
      block('new.example')
    ])
    const later = decideSender(after, { email: 'a@shop.example', verified: true }, true, ME, 9)
    expect(undoSenderRuleChange(later, change)).toEqual(later)
    // Removed in Settings meanwhile: it stays removed
    expect(undoSenderRuleChange([block('other.example')], change)).toEqual([block('other.example')])
  })
})

describe('sorting mail that arrives', () => {
  it('sends blocked mail to Junk, from sub-domains too, and leaves the rest', () => {
    const rules = [block('shop.example')]
    expect(sortArrivedMail(rules, [mail('a@news.shop.example', { verified: undefined })], never).moveTo).toBe('junk')
    expect(sortArrivedMail(rules, [mail('a@workshop.example')], never)).toEqual({ moving: [], judged: [] })
  })

  it('lets the real sender through when only forgeries are blocked', () => {
    const rules = [block('bank.example', { forgedOnly: true })]
    expect(sortArrivedMail(rules, [mail('a@bank.example')], never).moveTo).toBeUndefined()
    expect(sortArrivedMail(rules, [mail('a@bank.example', { verified: undefined })], never).moveTo).toBeUndefined()
    expect(sortArrivedMail(rules, [mail('a@bank.example', { verified: false })], never).moveTo).toBe('junk')
  })

  it('brings junked mail back only when the sender is proven', () => {
    const rules = [allow('shop.example')]
    const junked = { folderRole: 'junk' }
    expect(sortArrivedMail(rules, [mail('a@shop.example', junked)], never).moveTo).toBe('inbox')
    for (const verified of [false, undefined]) {
      expect(sortArrivedMail(rules, [mail('a@shop.example', { ...junked, verified })], never)).toEqual({ moving: [], judged: [] })
    }
  })

  it('leaves mail from before the decision, and mail it decided about once', () => {
    const rules = [block('shop.example')]
    expect(sortArrivedMail(rules, [mail('a@shop.example', { receivedAt: 50 })], never)).toEqual({ moving: [], judged: [] })
    const first = sortArrivedMail(rules, [mail('a@shop.example')], never)
    const stored = judgedKeys(rememberJudged(null, first.judged))
    expect(sortArrivedMail(rules, [mail('a@shop.example')], (k) => stored.has(k))).toEqual({ moving: [], judged: [] })
  })

  it('remembers allowed mail that arrived in the Inbox, so junking it by hand holds', () => {
    expect(sortArrivedMail([allow('shop.example')], [mail('a@shop.example')], never)).toEqual({ moving: [], judged: ['<a@shop.example>'] })
  })

  it('keeps a conversation with other people in the Inbox', () => {
    const rules = [block('shop.example')]
    const talk = [mail('friend@home.example', { receivedAt: 10 }), mail('a@shop.example')]
    expect(sortArrivedMail(rules, talk, never)).toEqual({ moving: [], judged: ['<a@shop.example>'] })
    const mine = [mail('me@work.example', { own: true }), mail('a@shop.example')]
    expect(sortArrivedMail(rules, mine, never).moveTo).toBe('junk')
  })

  it('moves only the new messages, and leaves what was there or was put back by hand', () => {
    const rules = [block('shop.example')]
    const older = mail('a@shop.example', { id: 'older', key: '<older>', receivedAt: 50 })
    const back = mail('a@shop.example', { id: 'back', key: '<back>' })
    const fresh = mail('b@shop.example', { id: 'fresh', key: '<fresh>' })
    expect(sortArrivedMail(rules, [older, back, fresh], (k) => k === '<back>')).toEqual({ moveTo: 'junk', moving: ['fresh'], judged: ['<fresh>'] })
  })

  it('rescues only the proven message of a conversation', () => {
    const talk = [
      mail('a@shop.example', { id: 'inbox', key: '<1>' }),
      mail('a@shop.example', { id: 'real', key: '<2>', folderRole: 'junk' }),
      mail('a@shop.example', { id: 'forged', key: '<3>', folderRole: 'junk', verified: false })
    ]
    expect(sortArrivedMail([allow('shop.example')], talk, never)).toMatchObject({ moveTo: 'inbox', moving: ['real'] })
  })

  it('counts an address before its domain', () => {
    const rules = [block('work.example'), allow('boss@work.example')]
    expect(sortArrivedMail(rules, [mail('boss@work.example')], never).moveTo).toBeUndefined()
    expect(sortArrivedMail(rules, [mail('boss@work.example', { verified: false })], never).moveTo).toBe('junk')
  })
})

describe('the stored list', () => {
  it('drops what is no rule', () => {
    const good = block('shop.example', { forgedOnly: true })
    expect(
      parseSenderRules(
        JSON.stringify([good, { sender: 'com', action: 'block' }, { sender: 'x.example', action: 'delete' }, null, { ...allow('a b@x.example') }])
      )
    ).toEqual([good])
    expect(parseSenderRules('not json')).toEqual([])
    expect(parseSenderRules(null)).toEqual([])
  })
})

describe('what the person reads', () => {
  it('says what happens to later mail', () => {
    expect(spamNotice(true, 1, [block('shop.example')])).toBe('Moved conversation to Junk. New mail from shop.example goes there too.')
    expect(spamNotice(true, 1, [block('bank.example', { forgedOnly: true })])).toContain('only pretends to be from bank.example')
    expect(spamNotice(false, 2, [allow('a.example'), allow('b.example')])).toBe(
      'Moved 2 conversations to Inbox. Mail proven to be from these 2 senders stays out of Junk.'
    )
    expect(spamNotice(true, 1, [])).toBe('Moved conversation to Junk.')
  })
})
