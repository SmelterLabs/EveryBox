// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AppSettings, ThemeId } from '../packages/shared/src/types'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  contrastRatio,
  normalizeEmailDarkMode,
  parseCssColor,
  type DarkModePalette,
  type RGB
} from '../src/renderer/src/utils/emailDarkMode'
import { collapseQuotedReplies } from '../src/renderer/src/utils/quoteCollapse'
import { remapDocumentSelectors, sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'

const DARK_BG: RGB = { r: 24, g: 30, b: 41 }
const DARK_PALETTE: DarkModePalette = {
  bg: DARK_BG,
  text: { r: 238, g: 242, b: 249 },
  mutedText: { r: 154, g: 167, b: 188 },
  accentText: { r: 96, g: 165, b: 250 },
  border: { r: 82, g: 96, b: 120 }
}

function parseRgbOrThrow(value: string): RGB {
  const parsed = parseCssColor(value)
  if (!parsed) throw new Error(`Expected parseable CSS color, got "${value}"`)
  return { r: parsed.r, g: parsed.g, b: parsed.b }
}

describe('sanitizeEmailHtml: document/body preservation & inline images', () => {
  it('preserves <body> attributes (bgcolor, style, dir, class) and <head><style> rules', () => {
    const raw = `
      <!doctype html>
      <html lang="en" dir="ltr">
        <head>
          <style>
            html, body { margin: 0; background-color: #f4f4f4; font-family: Georgia, serif; }
            body.newsletter p { line-height: 1.5; }
            .body-wrap { padding: 12px; }
            @media (max-width: 600px) {
              body { width: 100%; }
            }
          </style>
        </head>
        <body bgcolor="#f4f4f4" class="newsletter" style="color: #222222; padding: 16px;">
          <div class="body-wrap"><p>Hello newsletter</p></div>
        </body>
      </html>
    `
    const result = sanitizeEmailHtml(raw)
    expect(result.bodyAttrs.bgcolor).toBe('#f4f4f4')
    expect(result.bodyAttrs.class).toBe('newsletter')
    expect(result.bodyAttrs.style).toContain('color: #222222')
    expect(result.bodyAttrs.dir).toBe('ltr')
    expect(result.bodyAttrs.lang).toBe('en')

    // <head><style> is preserved and html/body selectors are remapped to .email-root
    expect(result.html).toContain('.email-root { margin: 0; background-color: #f4f4f4; font-family: Georgia, serif; }')
    expect(result.html).toContain('.email-root.newsletter p { line-height: 1.5; }')
    expect(result.html).toContain('.body-wrap { padding: 12px; }')
    expect(result.html).toMatch(/@media\s*\(max-width:\s*600px\)\s*\{\s*\.email-root\s*\{\s*width:\s*100%;\s*\}\s*\}/)
  })

  it('remaps html/body selectors without touching class names, IDs, or property values', () => {
    const css =
      'html body > table { width: 600px; } #body-id { color: red; } .my-body { font-family: "Body Text", sans-serif; }'
    const remapped = remapDocumentSelectors(css)
    expect(remapped).toContain('.email-root > table { width: 600px; }')
    expect(remapped).toContain('#body-id { color: red; }')
    expect(remapped).toContain('.my-body { font-family: "Body Text", sans-serif; }')
  })

  it('allows safe raster data:image URIs including bmp and avif while rejecting svg', () => {
    const raw =
      '<img id="bmp" src="data:image/bmp;base64,Qk0=">' +
      '<img id="avif" src="data:image/avif;base64,AAAA">' +
      '<img id="svg" src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'
    const { html } = sanitizeEmailHtml(raw, { blockRemote: true })
    const root = document.createElement('div')
    root.innerHTML = html
    expect(root.querySelector('#bmp')?.getAttribute('src')).toBe('data:image/bmp;base64,Qk0=')
    expect(root.querySelector('#avif')?.getAttribute('src')).toBe('data:image/avif;base64,AAAA')
    expect(root.querySelector('#svg')?.hasAttribute('src')).toBe(false)
  })
})

describe('EmailHtmlBody rendering overhaul', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
    document.documentElement.removeAttribute('data-theme')
    useAppStore.setState({ settings: null })
  })

  async function renderEmail(html: string, theme: ThemeId = 'dark') {
    document.documentElement.setAttribute('data-theme', theme)
    useAppStore.setState({
      settings: {
        theme,
        uiTheme: 'everybox',
        privacy: { blockRemoteImages: false, trustedImageSenders: [] }
      } as unknown as AppSettings
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)
    const shadow = host?.shadowRoot
    if (!shadow) throw new Error('Expected ShadowRoot on EmailHtmlBody host')
    const paperCard = container.querySelector('[data-paper-card="true"]') as HTMLElement | null
    return { container, host: host!, shadow, paperCard }
  }

  it('applies preserved <body> bgcolor, style, class, and dir onto .email-root', async () => {
    const html = `
      <html>
        <head><style>body { font-family: Georgia, serif; }</style></head>
        <body bgcolor="#f4f4f4" class="promo-mail" dir="rtl" style="padding: 12px;">
          <p>Formatted body</p>
        </body>
      </html>
    `
    const { shadow } = await renderEmail(html, 'light')
    const emailRoot = shadow.querySelector('.email-root') as HTMLElement
    expect(emailRoot.classList.contains('promo-mail')).toBe(true)
    expect(emailRoot.getAttribute('dir')).toBe('rtl')
    expect(emailRoot.style.padding).toBe('12px')
    expect(parseRgbOrThrow(emailRoot.style.backgroundColor)).toEqual({ r: 244, g: 244, b: 244 })
  })

  it('uses overflow-wrap: break-word, Outlook MsoNormal zero margin, and preserves attribute-sized images', async () => {
    const html = `
      <div class="WordSection1">
        <p class="MsoNormal">Line one</p>
        <p class="MsoNormal">&nbsp;</p>
        <p class="MsoNormal">Line two</p>
        <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="1" height="20" />
      </div>
    `
    const { shadow } = await renderEmail(html, 'light')
    const css = shadow.querySelector('style')?.textContent || ''
    expect(css).toContain('overflow-wrap: break-word;')
    expect(css).not.toContain('word-break: break-word;')
    expect(css).toMatch(/:where\(p\.MsoNormal,\s*p\[class\*="Mso"\]\)\s*\{\s*margin:\s*0;\s*\}/)
    expect(css).toMatch(/:where\(p:not\(\.MsoNormal\):not\(\[class\*="Mso"\]\)\)\s*\{\s*margin:\s*0 0 0\.75em;\s*\}/)
    expect(css).toMatch(/:where\(img:not\(\[height\]\)\)\s*\{\s*height:\s*auto;\s*\}/)
  })

  it('renders designed marketing/newsletter HTML in a light paper card by default in dark mode with toggle to dark', async () => {
    const newsletterHtml = `
      <html>
        <body bgcolor="#f4f4f4">
          <table role="presentation" width="600" bgcolor="#ffffff" cellpadding="0" cellspacing="0">
            <tr>
              <td>
                <table width="100%">
                  <tr>
                    <td bgcolor="#ffffff"><h1 style="color: #111111;">Weekly Digest</h1><p style="color: #333333;">Story one</p></td>
                    <td bgcolor="#ffffff"><p style="color: #333333;">Story two</p></td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
      </html>
    `
    const { container: c, paperCard } = await renderEmail(newsletterHtml, 'dark')
    expect(paperCard).not.toBeNull()

    // Toggle button starts in "Dark background" mode so user can flip back to dark-adapted
    const toggle = c.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement | null
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      toggle!.click()
    })
    expect(c.querySelector('[data-paper-card="true"]')).toBeNull()
    expect(c.querySelector('button[aria-label="View message on light background"]')).not.toBeNull()
  })

  it('adapts simple correspondence/replies directly to dark surface without paper card', async () => {
    const simpleReplyHtml = `
      <div class="WordSection1">
        <p class="MsoNormal" style="color: #111111;">Thanks for sending that over — looks good to me.</p>
        <p class="MsoNormal" style="color: #222222;">Best,<br/>Alex</p>
      </div>
    `
    const { shadow, paperCard } = await renderEmail(simpleReplyHtml, 'dark')
    expect(paperCard).toBeNull()
    const firstP = shadow.querySelector('p.MsoNormal') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(firstP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
  })

  it('adapts table, td, and div borders on dark surfaces', async () => {
    const html = `
      <div style="border: 1px solid #111111;">
        <table style="border: 1px solid #141414;">
          <tr>
            <td style="border-bottom: 1px solid #ffffff;">Cell</td>
          </tr>
        </table>
      </div>
    `
    const { shadow } = await renderEmail(html, 'dark')
    const box = shadow.querySelector('.email-root > div') as HTMLElement
    const table = shadow.querySelector('table') as HTMLElement
    const td = shadow.querySelector('td') as HTMLElement

    // Dark invisible borders lifted to palette.border
    expect(contrastRatio(parseRgbOrThrow(box.style.borderTopColor), DARK_BG)).toBeGreaterThanOrEqual(1.5)
    expect(contrastRatio(parseRgbOrThrow(table.style.borderTopColor), DARK_BG)).toBeGreaterThanOrEqual(1.5)
    // Harsh white gridline softened to palette.border
    expect(parseRgbOrThrow(td.style.borderBottomColor)).toEqual(DARK_PALETTE.border)
  })

  it('respects background-image hero banners and never inverts light text over photos', () => {
    const rootEl = document.createElement('div')
    rootEl.innerHTML = `
      <div id="hero" style="background-image: url('https://cdn.example.com/hero.jpg'); background-color: #f8fafc;">
        <h1 id="hero-title" style="color: #ffffff;">Summer Collection</h1>
        <p id="hero-sub" style="color: #f1f5f9;">Explore new arrivals</p>
        <div id="solid-card" style="background-color: #ffffff;">
          <p id="card-text" style="color: #f1f5f9;">Inside solid white card</p>
        </div>
      </div>
    `
    document.body.appendChild(rootEl)
    try {
      normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      const heroTitle = rootEl.querySelector('#hero-title') as HTMLElement
      const heroSub = rootEl.querySelector('#hero-sub') as HTMLElement
      const cardText = rootEl.querySelector('#card-text') as HTMLElement

      // Light text directly over hero background-image is untouched
      expect(parseRgbOrThrow(heroTitle.style.color)).toEqual({ r: 255, g: 255, b: 255 })
      expect(parseRgbOrThrow(heroSub.style.color)).toEqual({ r: 241, g: 245, b: 249 })

      // Solid opaque child card covering the photo still gets readable dark ink
      expect(contrastRatio(parseRgbOrThrow(cardText.style.color), { r: 255, g: 255, b: 255 })).toBeGreaterThanOrEqual(4.5)
    } finally {
      rootEl.remove()
    }
  })

  it('adapts long threads with >5,000 DOM nodes all the way to the bottom', () => {
    const rootEl = document.createElement('div')
    const count = 5500
    const parts: string[] = []
    for (let i = 0; i < count; i++) {
      parts.push(`<p style="color: #111111;">Line ${i}</p>`)
    }
    rootEl.innerHTML = parts.join('')
    document.body.appendChild(rootEl)
    try {
      const adjusted = normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      expect(adjusted).toBeGreaterThanOrEqual(count)
      const lastP = rootEl.lastElementChild as HTMLElement
      expect(contrastRatio(parseRgbOrThrow(lastP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    } finally {
      rootEl.remove()
    }
  })
})

describe('collapseQuotedReplies', () => {
  it('collapses Gmail .gmail_quote behind a clickable ... toggle', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <div><p>Sounds great, see you Thursday!</p></div>
      <div class="gmail_quote">
        <div class="gmail_attr">On Wed, Jan 14, 2026 at 2:00 PM Sam &lt;sam@example.com&gt; wrote:</div>
        <blockquote>Can we meet Thursday at 3?</blockquote>
      </div>
    `
    expect(collapseQuotedReplies(root)).toBe(1)
    const toggle = root.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const content = root.querySelector('.eb-quote-content') as HTMLElement
    expect(toggle).not.toBeNull()
    expect(toggle.textContent).toBe('...')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(content.hidden).toBe(true)
    expect(content.textContent).toContain('Can we meet Thursday at 3?')

    // Click to expand
    toggle.click()
    expect(content.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    // Click again to collapse
    toggle.click()
    expect(content.hidden).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('collapses Outlook #divRplyFwdMsg including preceding <hr> and trailing quoted body', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <div><p>Approved, go ahead.</p></div>
      <hr />
      <div id="divRplyFwdMsg"><b>From:</b> Jordan &lt;jordan@example.com&gt;<br/><b>Sent:</b> Mon 9:00 AM</div>
      <div><p>Please confirm the budget numbers.</p></div>
    `
    expect(collapseQuotedReplies(root)).toBe(1)
    const content = root.querySelector('.eb-quote-content') as HTMLElement
    expect(content.hidden).toBe(true)
    expect(content.querySelector('hr')).not.toBeNull()
    expect(content.querySelector('#divRplyFwdMsg')).not.toBeNull()
    expect(content.textContent).toContain('Please confirm the budget numbers.')
    expect(root.firstElementChild?.textContent).toContain('Approved, go ahead.')
  })

  it('collapses .OutlookMessageHeader and classic From:/Sent: blocks', () => {
    const root1 = document.createElement('div')
    root1.innerHTML = `
      <p>Got it, thanks.</p>
      <div class="OutlookMessageHeader">From: A@example.com</div>
      <p>Earlier message text.</p>
    `
    expect(collapseQuotedReplies(root1)).toBe(1)
    expect((root1.querySelector('.eb-quote-content') as HTMLElement).textContent).toContain('Earlier message text.')

    const root2 = document.createElement('div')
    root2.innerHTML = `
      <p class="MsoNormal">Sure thing!</p>
      <div><p class="MsoNormal"><b>From:</b> Taylor &lt;taylor@example.com&gt;<br/><b>Sent:</b> Tuesday, Feb 3, 2026 10:15 AM<br/><b>To:</b> Morgan<br/><b>Subject:</b> Re: Schedule</p></div>
      <p class="MsoNormal">Original schedule details.</p>
    `
    expect(collapseQuotedReplies(root2)).toBe(1)
    const content2 = root2.querySelector('.eb-quote-content') as HTMLElement
    expect(content2.hidden).toBe(true)
    expect(content2.textContent).toContain('Original schedule details.')
  })

  it('collapses Apple Mail <blockquote type="cite"> together with its "On ... wrote:" line', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <p>Will do!</p>
      <div>On Jan 10, 2026, at 4:12 PM, Pat &lt;pat@example.com&gt; wrote:</div>
      <blockquote type="cite"><p>Could you send the updated deck?</p></blockquote>
    `
    expect(collapseQuotedReplies(root)).toBe(1)
    const content = root.querySelector('.eb-quote-content') as HTMLElement
    expect(content.hidden).toBe(true)
    expect(content.textContent).toContain('On Jan 10, 2026')
    expect(content.textContent).toContain('Could you send the updated deck?')
  })

  it('does not collapse when there is no preceding non-quoted content', () => {
    const root = document.createElement('div')
    root.innerHTML = '<blockquote><p>Only quoted content here</p></blockquote>'
    expect(collapseQuotedReplies(root)).toBe(0)
    expect(root.querySelector('.eb-quote-toggle')).toBeNull()
  })
})
