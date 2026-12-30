// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Message } from '../packages/shared/src/types'
import { buildQuotedMessageContext, formatQuotedReplyHtml } from '../src/renderer/src/utils/replyHelper'
import { composeOutgoingEmail } from '../src/renderer/src/utils/composerHtml'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'

function message(bodyHtml: string): Message {
  return {
    from: { name: 'Sender', email: 'sender@example.com' },
    to: [{ email: 'me@example.com' }],
    cc: [],
    date: 0,
    subject: 'Hello',
    bodyHtml,
    bodyText: 'Hello'
  } as unknown as Message
}

function quotedStyles(bodyHtml: string): string[] {
  const doc = new DOMParser().parseFromString(buildQuotedMessageContext(message(bodyHtml), 'Hello').bodyHtml, 'text/html')
  return Array.from(doc.querySelectorAll('[style]'), (el) => el.getAttribute('style') || '')
}

describe('quoted mail stays inside its own block', () => {
  it.each([
    ['absolute positioning over the reply', 'position:absolute;top:0;left:0;width:100%;background:#fff;z-index:9'],
    ['fixed positioning', 'position:fixed;inset:0'],
    ['a stacking order', 'z-index:2147483647'],
    ['offsets', 'top:-400px;right:0;bottom:0;left:-10px'],
    ['inset', 'inset:-300px 0 0 0'],
    ['a negative margin', 'margin-top:-500px'],
    ['a negative margin shorthand', 'margin:-500px 0 0 0'],
    ['a negative margin written as a sum', 'margin-top:calc(0px - 500px)'],
    ['a transform', 'transform:translateY(-500px)'],
    ['a vendor-prefixed transform', '-webkit-transform:translateY(-500px)'],
    ['uppercase forbidden properties', 'POSITION:absolute;TOP:0;MARGIN-TOP:-200px;TRANSFORM:translateY(-100px)'],
    ['a float', 'float:left'],
    ['an escaped property name', 'posit\\69on:absolute;t\\6fp:0'],
    ['a property split by a comment', 'position/**/:absolute']
  ])('removes %s from inline styles', (_label, style) => {
    const styles = quotedStyles(`<div style="${style};color:red">Approved</div>`)
    const joined = styles.join(';')
    expect(joined).not.toMatch(/position|z-index|inset|transform|float|(?:^|[;\s])(?:top|right|bottom|left)\s*:|margin[\w-]*:[^;]*-/i)
    expect(joined).toContain('color: red')
  })

  it('keeps ordinary quoted formatting', () => {
    const html =
      '<table style="width:600px;border-collapse:collapse;background-color:#f5f5f5">' +
      '<tr><td style="padding:8px;border:1px solid #ccc;font-family:Georgia, serif;font-size:15px;color:#336699;text-align:center">Cell</td></tr>' +
      '</table><p style="margin:0 0 12px 0;font-weight:bold">Para</p><img src="cid:logo" width="120" style="display:block">'
    const quoted = buildQuotedMessageContext(message(html), 'Hello').bodyHtml
    expect(quoted).toMatch(/width:\s*600px/)
    expect(quoted).toContain('background-color')
    expect(quoted).toMatch(/padding:\s*8px/)
    expect(quoted).toMatch(/font-family:\s*Georgia, serif/)
    expect(quoted).toMatch(/font-size:\s*15px/)
    expect(quoted).toMatch(/text-align:\s*center/)
    expect(quoted).toMatch(/margin:\s*0(?:px)? 0(?:px)? 12px/)
    expect(quoted).toMatch(/font-weight:\s*bold/)
    expect(quoted).toContain('src="cid:logo"')
    expect(quoted).toContain('Cell')
  })

  it.each([
    ['reply', false],
    ['forward', true]
  ])('wraps a %s quote in a positioned, clipped block of its own', (_label, isForward) => {
    const quoted = buildQuotedMessageContext(message('<p>Quoted</p>'), 'Hello')
    const root = document.createElement('div')
    root.innerHTML = composeOutgoingEmail({ quotedHtml: formatQuotedReplyHtml({ ...quoted, isForward }) }).bodyHtml
    const wrapper = root.firstElementChild as HTMLElement
    expect(wrapper.style.position).toBe('relative')
    expect(wrapper.style.overflowY).toBe('hidden')
    expect(wrapper.style.overflowX).toBe('auto')
    expect(wrapper.style.isolation).toBe('isolate')
    expect(wrapper.style.zIndex).toBe('0')
    expect(wrapper.textContent).toContain('Quoted')
  })
})

describe('message bodies shown in the app', () => {
  async function shown(html: string): Promise<{ shadow: ShadowRoot; css: string; close: () => Promise<void> }> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => root.render(React.createElement(EmailHtmlBody, { html })))
    const shadow = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)!.shadowRoot!
    const css = shadow.querySelector('style')!.textContent!
    return { shadow, css, close: () => act(async () => root.unmount()) }
  }

  it('holds a quote in place whatever its own styles say', async () => {
    const { shadow, css, close } = await shown(
      '<p>Mine</p><blockquote style="position:static!important;overflow:visible!important;margin-top:-400px!important;display:contents">Old</blockquote>' +
        '<div class="gmail_quote" style="margin-bottom:-90px;color:red!important">Older</div><blockquote style="display:none">Hidden</blockquote>'
    )
    const [quote, hidden] = shadow.querySelectorAll('blockquote')
    const gmail = shadow.querySelector<HTMLElement>('.gmail_quote')!
    const toggle = shadow.querySelector<HTMLButtonElement>('.eb-quote-toggle')
    const quoteContent = shadow.querySelector<HTMLElement>('.eb-quote-content')
    // Visible quotes are contained immediately; collapsed .gmail_quote is held hidden behind
    // `.eb-quote-content[hidden]` until expanded, then contained synchronously while visible.
    expect(quoteContent?.hidden).toBe(true)
    if (toggle) {
      await act(async () => {
        toggle.click()
      })
    }
    for (const el of [quote, gmail]) {
      for (const name of ['position', 'overflow-x', 'overflow-y']) expect(el.style.getPropertyPriority(name)).toBe('')
      expect(el.style.marginTop).toBe('0px')
      expect(el.style.marginBottom).toMatch(/^\d+(?:\.\d+)?px$/)
      expect(el.style.display).toBe('block')
    }
    expect(gmail.style.color).not.toBe('')
    expect(hidden.style.display).toBe('none')
    // The rules that hold it are in a layer without a name, which no style in the email can add to
    expect(css).toMatch(/@layer\s*\{[^{}]*blockquote\s*\{[^}]*contain: layout paint !important/)
    expect(css).not.toMatch(/@layer\s+\w/)
    expect(css).toMatch(/\.eb-quote-content\[hidden\]\s*\{\s*display: none !important/)
    await close()
  })

  it('keeps styles that came with a quote inside that quote', async () => {
    const { shadow, close } = await shown(
      '<style>i{color:green}</style><p>Mine</p><blockquote><div><style>p{display:none} } body{color:red} b{color:blue}</style></div><p>Old</p></blockquote>'
    )
    const quote = shadow.querySelector('blockquote')!
    const style = quote.querySelector('style')!
    expect(style.parentElement).toBe(quote)
    expect(style.textContent).toMatch(/^@scope \{[^]*display: none[^]*\}$/)
    expect(style.textContent!.split('{').length).toBe(style.textContent!.split('}').length)
    expect(style.textContent).not.toContain('.email-root')
    expect(shadow.querySelector('.email-root > style')!.textContent).toBe('i{color:green}')
    await close()
  })

  it('contains every quote block in the message box', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      root.render(React.createElement(EmailHtmlBody, { html: '<p>Mine</p><blockquote>Quoted</blockquote>' }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)
    const css = host?.shadowRoot?.querySelector('style')?.textContent || ''
    expect(css).toMatch(/blockquote\s*\{[^}]*position:\s*relative\s*!important[^}]*isolation:\s*isolate\s*!important[^}]*overflow-y:\s*hidden\s*!important/)
    await act(async () => root.unmount())
  })
})
