// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account, AppSettings, Message } from '../packages/shared/src/types'
import { authServerName, judgeSender, learnAuthServerOverTime, mayActForSender } from '../packages/shared/src/sender-verification'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { useAppStore } from '../src/renderer/src/store/useAppStore'

const FROM = 'news@shop.example'
// The account's own mail server
const SERVER = 'example.net'
// The header lines of a message with these results, in this order; '-' stands for a Received line
const lines = (results: string[]) => results.map((r) => (r === '-' ? 'Received: from a by b' : `Authentication-Results: ${r}`)).join('\r\n')
const verdict = (results: string[], from = FROM, server: string | undefined = SERVER) => judgeSender(lines(results), from, server).verified
const isVerifiedBy = (results: string[], from: string, server: string | undefined) => judgeSender(lines(results), from, server).verified === true
const isFromDomainVerified = (results: string[], from: string) => isVerifiedBy(results, from, SERVER)

describe('isFromDomainVerified', () => {
  it('accepts DMARC pass for the From domain or its parent', () => {
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass (p=REJECT) header.from=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=shop.example'], 'a@mail.shop.example')).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=mail.shop.example'], FROM)).toBe(false)
  })

  it('accepts aligned DKIM, by header.d or by the signing identity', () => {
    expect(isFromDomainVerified(['mx.example.net; dkim=pass (signature was verified) header.d=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=shop.example'], 'a@mail.shop.example')).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.i=@shop.example header.s=s1 header.b=abc'], FROM)).toBe(true)
  })

  it('accepts aligned SPF on the envelope sender', () => {
    expect(
      isFromDomainVerified(
        ['mx.example.net; spf=pass (mx.example.net: domain of bounce@shop.example designates 192.0.2.1) smtp.mailfrom=bounce@shop.example'],
        FROM
      )
    ).toBe(true)
  })

  it('rejects failures, missing headers and results that are not pass', () => {
    expect(isFromDomainVerified([], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; none'], FROM)).toBe(false)
    expect(
      isFromDomainVerified(['mx.example.net; dmarc=fail header.from=shop.example; dkim=neutral header.d=shop.example; spf=softfail smtp.mailfrom=shop.example'], FROM)
    ).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=shop.example'], '')).toBe(false)
  })

  it('reads only the topmost header, which the receiving server added last', () => {
    const forgedLower = 'mx.example.net; dmarc=pass header.from=shop.example'
    expect(isFromDomainVerified(['mx.example.net; dmarc=fail header.from=shop.example', forgedLower], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; spf=none smtp.mailfrom=attacker.example', forgedLower], FROM)).toBe(false)
  })

  it('rejects a pass for a different or look-alike domain', () => {
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=attacker.example'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=shop.example.attacker.example'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; spf=pass smtp.mailfrom=x@shop.example.attacker.example'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=attacker.example'], 'news@shop.example.attacker.example')).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=xshop.example'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=example'], FROM)).toBe(false)
  })

  it('never reads a result out of a comment or a quoted string', () => {
    expect(isFromDomainVerified(['mx.example.net; dkim=fail (dkim=pass header.d=shop.example) header.d=attacker.example'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dkim=fail reason="x; dkim=pass header.d=shop.example"'], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from="shop.example"'], FROM)).toBe(true)
  })

  it('ignores anything past the first 8 KB and stays fast on a huge header', () => {
    const padded = `mx.example.net; ${'x'.repeat(9000)}; dmarc=pass header.from=shop.example`
    expect(isFromDomainVerified([padded], FROM)).toBe(false)
    const hostile = `mx.example.net; ${'(('.repeat(200_000)}${'; dkim=pass header.d=a'.repeat(50_000)}`
    const start = performance.now()
    expect(isFromDomainVerified([hostile], FROM)).toBe(false)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('believes only the account\'s own mail server', () => {
    const forged = 'mx.any.example; dmarc=pass header.from=shop.example'
    expect(isVerifiedBy([forged], FROM, SERVER)).toBe(false)
    expect(isVerifiedBy([forged], FROM, undefined)).toBe(false)
    expect(isVerifiedBy(['mx7.example.net; dmarc=pass header.from=shop.example'], FROM, SERVER)).toBe(true)
    // Microsoft writes its results without a server name
    const unnamed = 'spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=shop.example; dkim=none; dmarc=pass action=none header.from=shop.example;compauth=pass'
    expect(isVerifiedBy([unnamed], FROM, '')).toBe(true)
    expect(isVerifiedBy([unnamed], FROM, SERVER)).toBe(false)
  })

  it('names the provider, not the machine', () => {
    const names: [string, string][] = [
      ['mx.host.co.uk; none', 'host.co.uk'], ['mx7.other.com.au; none', 'other.com.au'], ['mx1.o2.pl; none', 'o2.pl'],
      ['mx07.rug.nl; none', 'rug.nl'], ['mx1.mail.example.net 1; none', 'example.net'], ['dkim=none; spf=none', '']
    ]
    for (const [header, name] of names) expect(authServerName(header)).toBe(name)
  })

  it('is never convinced by a sub-domain of the From domain', () => {
    for (const dmarc of ['dmarc=none header.from=shop.example; ', '']) {
      expect(isFromDomainVerified([`mx.example.net; ${dmarc}dkim=pass header.d=evil.shop.example`], FROM)).toBe(false)
      expect(isFromDomainVerified([`mx.example.net; ${dmarc}spf=pass smtp.mailfrom=x@evil.shop.example`], FROM)).toBe(false)
      expect(isFromDomainVerified([`mx.example.net; ${dmarc}dkim=pass header.d=shop.example`], 'a@mail.shop.example')).toBe(true)
    }
  })

  it('reads the results of a server that writes a header for each check', () => {
    const [bimi, pass, dkim] = ['bimi.example.net; bimi=skipped', 'dmarc.example.net; dmarc=pass header.from=shop.example', 'dkim.example.net; dkim=pass header.d=shop.example']
    expect(verdict([bimi, pass, dkim, '-', '-'])).toBe(true)
    expect(verdict([bimi, 'dmarc.example.net; dmarc=fail header.from=shop.example', dkim, '-'])).toBe(false)
    expect(verdict([bimi, dkim, '-', pass])).toBe(true)
    // What stands under a Received line can be the sender's
    expect(verdict(['spf.example.net; spf=none', '-', pass])).toBe(false)
    expect(verdict(['-', 'spf.example.net; spf=none', pass, '-'])).toBe(false)
    expect(verdict(['spf.example.net; spf=none', pass])).toBe(false)
    expect(verdict(['spf.example.net; spf=none', 'mx.other.example; none', pass, '-'])).toBe(false)
    // Its first header alone says nothing about the sender
    expect(verdict(['-', bimi, pass, '-'])).toBeUndefined()
    expect(mayActForSender(undefined)).toBe(true)
  })

  it('tells "nobody checked" from "not vouched for"', () => {
    const pass = 'mx.example.net; dmarc=pass header.from=shop.example'
    expect(judgeSender(lines([pass]), FROM, undefined)).toEqual({ verified: undefined, refused: false })
    expect([verdict([]), verdict(['mx.example.net; none']), verdict(['mx.else.example; dmarc=pass header.from=shop.example'])]).toEqual([false, false, false])
    expect(judgeSender(lines(['mx.example.net; dmarc=fail header.from=shop.example']), FROM, SERVER)).toEqual({ verified: false, refused: true })
    expect([true, undefined, false].map(mayActForSender)).toEqual([true, true, false])
  })

  it('lets a DMARC result decide when there is one', () => {
    const dkim = 'dkim=pass header.d=evil.shop.example'
    expect(isFromDomainVerified([`mx.example.net; dmarc=fail header.from=shop.example; ${dkim}`], FROM)).toBe(false)
    expect(isFromDomainVerified([`mx.example.net; ${dkim}; dmarc=permerror header.from=shop.example`], FROM)).toBe(false)
    expect(isFromDomainVerified(['mx.example.net; dmarc=none header.from=shop.example; dkim=pass header.d=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass(p=REJECT) header.from=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=shop.example; dmarc=fail header.from=shop.example'], FROM)).toBe(false)
  })

  it.each([
    'dkim=pass header.d=shop.example(.attacker.example',
    'dkim=pass header.d=shop.example(.attacker.example) header.s=x',
    'dkim=pass header.i=@shop.example(.attacker.example',
    'spf=pass smtp.mailfrom=x@shop.example(.attacker.example',
    'dkim=pass header.d="shop.example',
    'spf=pass (domain of x) dkim=pass header.d=shop.example designates) smtp.mailfrom=attacker.example',
    'dkim=pass header.d=shop.example\\;.attacker.example',
    'dkim=pass header.d=shop.example,attacker.example'
  ])('is not fooled by a crafted domain: %s', (result) => {
    expect(isFromDomainVerified([`mx.example.net; ${result}`], FROM)).toBe(false)
  })

  it('does not decide on a header that was cut', () => {
    const start = 'mx.example.net; dkim=pass header.i=@'
    const long = `${start}${'x'.repeat(8192 - start.length - 13)}@shop.example.attacker.example`
    expect(isFromDomainVerified([long], FROM)).toBe(false)
  })
})

describe('the server that checks senders, learned from Inbox mail', () => {
  const DAY = 86_400_000
  const own = 'mx3.mail.example.net; dkim=none'
  const forged = 'mx.evil.example; dmarc=pass header.from=bank.example'
  let key = 0
  // One day's mail: `headers` are the topmost results of its messages, undefined for a message without one
  const day = (n: number, ...headers: (string | undefined)[]) =>
    headers.map((h) => ({ key: String((key += 1)), headers: h && lines([h, '-']), receivedAt: 20_000 * DAY + n * DAY + key }))
  const times = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value)
  // The same with the results below the first Received line, where the sender may have written them
  const below = (n: number, ...headers: (string | undefined)[]) => day(n, ...headers).map((m, i) => ({ ...m, headers: lines(['-', ...(headers[i] ? [headers[i]!] : [])]) }))
  const learn = (...mail: ReturnType<typeof day>[]) => learnAuthServerOverTime(null, mail.flat())

  it('needs ten messages from three days, seen at once or bit by bit', () => {
    expect(learn(day(1, ...times(4, own)), day(2, ...times(4, own)), day(3, ...times(2, own))).server).toBe('example.net')
    expect(learn(day(1, ...times(4, own)), day(2, ...times(4, own))).server).toBeUndefined()
    expect(learn(day(1, own), day(2, own), day(3, own)).server).toBeUndefined()
    let sample: string | null = null
    const learned = Array.from({ length: 6 }, (_, n) => {
      const r = learnAuthServerOverTime(sample, day(n, own, own))
      sample = r.sample
      return r.server
    })
    expect(learned).toEqual([undefined, undefined, undefined, undefined, 'example.net', 'example.net'])
    expect(learn(...[1, 2, 3].map((n) => day(n, ...times(4, 'dkim=none; spf=none')))).server).toBe('')
  })

  it('is learned although a third of the mail comes without a result', () => {
    expect(learn(...[1, 2, 3, 4, 5].map((n) => day(n, own, undefined, own, own, undefined, own))).server).toBe('example.net')
  })

  it('takes seven days, and most of all mail, where the sender could have written it', () => {
    const over = (days: number, ...headers: (string | undefined)[]) => learn(...Array.from({ length: days }, (_, n) => below(n, ...headers))).server
    expect(over(6, own, own, own)).toBeUndefined()
    expect(over(7, own, own, own)).toBe('example.net')
    expect(over(7, own, undefined, own, own, undefined, own)).toBe('example.net')
    // A server that writes nothing, and somebody who mails forged results every day
    expect(over(30, undefined, undefined, undefined, forged, forged, forged, forged)).toBeUndefined()
    // Not even when his mail is the first of each day
    expect(over(30, ...times(8, forged), ...times(12, undefined))).toBeUndefined()
  })

  it('counts a message once, however often it is seen', () => {
    const mail = [...day(1, own), ...day(2, own), ...day(3, own)]
    const { sample } = learnAuthServerOverTime(null, mail)
    expect(learnAuthServerOverTime(sample, [...mail, ...mail])).toEqual({ server: undefined, sample })
  })

  it('is not taught by a burst of mail on a server that writes no results', () => {
    expect(learn(day(1, undefined, undefined, undefined), below(2, ...times(500, forged))).server).toBeUndefined()
    // Not even over a few days, against the mail that came before
    const before = Array.from({ length: 20 }, (_, n) => day(n, undefined))
    expect(learn(...before, ...[21, 22, 23, 24].map((n) => below(n, ...times(500, forged)))).server).toBeUndefined()
  })

  it('is not replaced while it is still seen, and is once it is gone', () => {
    const { server, sample } = learn(...[1, 2, 3, 4].map((n) => day(n, own, own, own)))
    expect(server).toBe('example.net')
    const burst = [5, 6, 7, 8, 9].flatMap((n) => day(n, ...times(500, forged)))
    expect(learnAuthServerOverTime(sample, burst).server).toBe('example.net')
    const moved = Array.from({ length: 40 }, (_, n) => day(10 + n, 'mx.newhost.example; dkim=none')).flat()
    expect(learnAuthServerOverTime(sample, moved).server).toBe('newhost.example')
  })

  it('starts again from a sample that cannot be read', () => {
    for (const broken of ['not json', '[["1|1","host.example"]]', '{"server":"evil.example","seen":5}']) {
      expect(learnAuthServerOverTime(broken, day(1, own)).server).toBeUndefined()
    }
  })
})

describe('trusted senders in the message view', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
  })

  async function show(
    message: Partial<Message>,
    opts: {
      block?: boolean
      provider?: Account['provider']
      trustedSenders?: string[]
      theme?: AppSettings['theme']
      saveSettings?: (settings: AppSettings) => Promise<void>
    } = {}
  ) {
    useAppStore.setState({
      settings: {
        theme: opts.theme ?? 'dark',
        privacy: { blockRemoteImages: opts.block ?? true, trustedImageSenders: opts.trustedSenders ?? [FROM] }
      } as unknown as AppSettings,
      ...(opts.saveSettings ? { saveSettings: opts.saveSettings } : {}),
      accounts: [{ id: 'acc', provider: opts.provider ?? 'imap' } as Account]
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const html = '<p>Hello</p><img src="https://images.example.invalid/pic.png">'
    const shown = { accountId: 'acc', from: { name: 'News', email: FROM }, folderRole: 'inbox', ...message } as Message
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html, message: shown }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)
    const isImageLoaded = () => !!host?.shadowRoot?.querySelector('img[src^="https://images.example.invalid"]')
    return {
      container,
      isImageLoaded,
      imageLoaded: isImageLoaded(),
      notice: container.textContent || ''
    }
  }

  it('loads images for a trusted sender the server vouched for', async () => {
    const view = await show({ senderVerified: true })
    expect(view.imageLoaded).toBe(true)
    expect(view.notice).not.toContain('Images hidden')
  })

  it('keeps images blocked for an unverified message and says why', async () => {
    const view = await show({ senderVerified: false })
    expect(view.imageLoaded).toBe(false)
    expect(view.notice).toContain('sender not verified')
    expect(view.notice).toContain('Load images')
    expect(view.notice).not.toContain('Always load from')
  })

  it('keeps images blocked in Junk and Trash even when verified', async () => {
    const junk = await show({ senderVerified: true, folderRole: 'junk' })
    expect(junk.imageLoaded).toBe(false)
    expect(junk.notice).toContain('in Junk')
    await act(async () => root!.unmount())
    root = null
    const trash = await show({ senderVerified: true, folderRole: 'trash' })
    expect(trash.imageLoaded).toBe(false)
  })

  it('asks the same of mail from classic Outlook', async () => {
    expect((await show({}, { provider: 'outlook-local' })).imageLoaded).toBe(false)
    await act(async () => root!.unmount())
    root = null
    expect((await show({ senderVerified: true }, { provider: 'outlook-local' })).imageLoaded).toBe(true)
    await act(async () => root!.unmount())
    root = null
    expect((await show({ folderRole: 'junk' }, { provider: 'outlook-local' })).imageLoaded).toBe(false)
  })

  it('loads every image when blocking is off', async () => {
    expect((await show({ senderVerified: false, folderRole: 'junk' }, { block: false })).imageLoaded).toBe(true)
  })

  it('hides Always load from and explains why for unverified senders and Junk or Trash before trusting', async () => {
    const unverified = await show({ senderVerified: false }, { trustedSenders: [] })
    expect(unverified.imageLoaded).toBe(false)
    expect(unverified.notice).toContain('Images hidden: sender not verified')
    expect(unverified.notice).toContain('Load images')
    expect(unverified.notice).not.toContain('Always load from')

    await act(async () => root!.unmount())
    root = null
    const junk = await show({ senderVerified: true, folderRole: 'junk' }, { trustedSenders: [] })
    expect(junk.imageLoaded).toBe(false)
    expect(junk.notice).toContain('Images hidden in Junk')
    expect(junk.notice).not.toContain('Always load from')

    await act(async () => root!.unmount())
    root = null
    const trash = await show({ senderVerified: true, folderRole: 'trash' }, { trustedSenders: [] })
    expect(trash.imageLoaded).toBe(false)
    expect(trash.notice).toContain('Images hidden in Trash')
    expect(trash.notice).not.toContain('Always load from')
  })

  it('loads images immediately when clicking Always load from for a verified sender', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined)
    const view = await show({ senderVerified: true }, { trustedSenders: [], saveSettings })
    expect(view.imageLoaded).toBe(false)
    expect(view.notice).toContain('Images hidden')

    const alwaysBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(`Always load from ${FROM}`)
    )
    expect(alwaysBtn).toBeDefined()

    await act(async () => {
      alwaysBtn!.click()
    })

    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(saveSettings.mock.calls[0][0].privacy.trustedImageSenders).toContain(FROM)
    expect(view.isImageLoaded()).toBe(true)
  })

  it('offers Always load from for a verified sender in classic Outlook and hides it when sender is empty', async () => {
    const outlook = await show({ senderVerified: true }, { provider: 'outlook-local', trustedSenders: [] })
    expect(outlook.notice).toContain(`Always load from ${FROM}`)

    await act(async () => root!.unmount())
    root = null
    const noSender = await show(
      { senderVerified: true, from: { name: 'Unknown', email: '' } },
      { trustedSenders: [] }
    )
    expect(noSender.notice).not.toContain('Always load from')
  })

  it('renders the dark-mode canvas toggle visibly in normal flow without hover and hides it in light themes', async () => {
    const darkView = await show({ senderVerified: false }, { trustedSenders: [], theme: 'dark' })
    const toggle = darkView.container.querySelector(
      'button[aria-label="View message on light background"]'
    ) as HTMLButtonElement | null
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-pressed')).toBe('false')
    expect(toggle!.className).not.toContain('opacity-0')
    expect(toggle!.className).not.toContain('absolute')
    expect(toggle!.textContent).toContain('Light background')

    await act(async () => {
      toggle!.click()
    })

    const darkModeToggle = darkView.container.querySelector(
      'button[aria-label="View message in dark mode"]'
    ) as HTMLButtonElement | null
    expect(darkModeToggle).not.toBeNull()
    expect(darkModeToggle!.getAttribute('aria-pressed')).toBe('true')
    expect(darkModeToggle!.textContent).toContain('Dark background')

    await act(async () => root!.unmount())
    root = null
    const lightView = await show({ senderVerified: false }, { trustedSenders: [], theme: 'light' })
    expect(lightView.container.querySelector('button[aria-label*="light background"]')).toBeNull()
  })
})

it('knows a forged sender from one nobody checked', () => {
  const refused = (header: string, server: string | undefined = 'host.example') => judgeSender(`Authentication-Results: ${header}`, 'a@example.org', server).refused
  expect(refused('mx.host.example; spf=fail; dmarc=fail (p=reject) header.from=example.org')).toBe(true)
  expect(refused('mx.host.example; dmarc=pass header.from=example.org')).toBe(false)
  expect(refused('mx.host.example; dmarc=none; spf=fail smtp.mailfrom=a@example.org')).toBe(false)
  expect(refused('mx.other.example; dmarc=fail header.from=example.org')).toBe(false)
  expect(judgeSender('', 'a@example.org', 'host.example').refused).toBe(false)
  expect(judgeSender('Authentication-Results: mx.host.example; dmarc=fail', 'a@example.org', undefined).refused).toBe(false)
})
