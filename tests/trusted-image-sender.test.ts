// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account, AppSettings, Message } from '../packages/shared/src/types'
import { isFromDomainVerified } from '../src/main/mail/sender-verification'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { useAppStore } from '../src/renderer/src/store/useAppStore'

const FROM = 'news@shop.example'

describe('isFromDomainVerified', () => {
  it('accepts DMARC pass for the From domain or its parent', () => {
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass (p=REJECT) header.from=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=shop.example'], 'a@mail.shop.example')).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dmarc=pass header.from=mail.shop.example'], FROM)).toBe(false)
  })

  it('accepts aligned DKIM, by header.d or by the signing identity', () => {
    expect(isFromDomainVerified(['mx.example.net; dkim=pass (signature was verified) header.d=shop.example'], FROM)).toBe(true)
    expect(isFromDomainVerified(['mx.example.net; dkim=pass header.d=mail.shop.example'], FROM)).toBe(true)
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

  it('keeps the address match for classic Outlook, which cannot pass the header on, outside Junk', async () => {
    expect((await show({}, { provider: 'outlook-local' })).imageLoaded).toBe(true)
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

  it('preserves Always load from for outlook-local outside Junk/Trash and hides it when sender is empty', async () => {
    const outlook = await show({}, { provider: 'outlook-local', trustedSenders: [] })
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
