// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AppSettings, ThemeId } from '../packages/shared/src/types'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  contrastRatio,
  isDarkTheme,
  parseCssColor,
  type RGB
} from '../src/renderer/src/utils/emailDarkMode'

const DARK_BG: RGB = { r: 24, g: 30, b: 41 }
const WHITE_BG: RGB = { r: 255, g: 255, b: 255 }

function parseRgbOrThrow(value: string): RGB {
  const parsed = parseCssColor(value)
  if (!parsed) throw new Error(`Expected parseable CSS color, got "${value}"`)
  return { r: parsed.r, g: parsed.g, b: parsed.b }
}

describe('emailDarkMode helpers', () => {
  it('distinguishes dark and light themes', () => {
    expect(isDarkTheme('dark')).toBe(true)
    expect(isDarkTheme('black')).toBe(true)
    expect(isDarkTheme('graphite')).toBe(true)
    expect(isDarkTheme(undefined)).toBe(true)
    expect(isDarkTheme('light')).toBe(false)
    expect(isDarkTheme('paper')).toBe(false)
  })

  it('parses hex, rgb, rgba, hsl, named, and legacy bare-hex colors', () => {
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(parseCssColor('#112233')).toEqual({ r: 17, g: 34, b: 51, a: 1 })
    expect(parseCssColor('rgb(34, 34, 34)')).toEqual({ r: 34, g: 34, b: 34, a: 1 })
    expect(parseCssColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 })
    expect(parseCssColor('white')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(parseCssColor('ffffff', true)).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(parseCssColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 })
  })
})

describe('EmailHtmlBody dark-mode readability', () => {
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
    return { container, host, shadow }
  }

  it('(a) fixes white-on-white when a container sets an explicit white background with unset body text', async () => {
    const html = `
      <table style="background-color: #ffffff;">
        <tr>
          <td>
            <h1 style="color: #111111;">Newsletter Title</h1>
            <p>Body paragraph with no explicit color.</p>
            <ul><li>List item with no explicit color.</li></ul>
            <a href="https://example.com">Read article</a>
          </td>
        </tr>
      </table>
    `
    const { shadow } = await renderEmail(html, 'dark')
    const table = shadow.querySelector('table') as HTMLElement
    const h1 = shadow.querySelector('h1') as HTMLElement
    const link = shadow.querySelector('a') as HTMLElement

    // Container gets crisp dark ink so body <p> and <li> inherit readable dark text
    const tableColor = parseRgbOrThrow(table.style.color)
    expect(contrastRatio(tableColor, WHITE_BG)).toBeGreaterThanOrEqual(4.5)

    // Explicit dark heading remains unchanged
    expect(parseRgbOrThrow(h1.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Link inside the white card is darkened from light-blue dark-mode accent to WCAG-AA contrast
    const linkColor = parseRgbOrThrow(link.style.color)
    expect(contrastRatio(linkColor, WHITE_BG)).toBeGreaterThanOrEqual(4.5)
  })

  it('(a2) fixes white-on-white for legacy bgcolor attributes and embedded <style> cards', async () => {
    const html = `
      <style>.card { background-color: #ffffff; }</style>
      <table bgcolor="ffffff"><tr><td><p>Legacy white table</p></td></tr></table>
      <div class="card"><p>Styled white card</p></div>
    `
    const { shadow } = await renderEmail(html, 'black')
    const table = shadow.querySelector('table') as HTMLElement
    const card = shadow.querySelector('.card') as HTMLElement

    expect(contrastRatio(parseRgbOrThrow(table.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(card.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
  })

  it('(b) fixes dark-on-dark when transparent elements set explicit dark text colors in dark mode', async () => {
    const html = `
      <div style="color: #222222;">
        <p style="color: #000000;">Explicit black text</p>
        <p style="color: #333333;">Explicit charcoal text</p>
        <font color="#1f497d">Outlook dark blue text</font>
        <a href="https://example.com" style="color: #0000ee;">Classic dark blue link</a>
      </div>
    `
    const { shadow } = await renderEmail(html, 'dark')
    const div = shadow.querySelector('div.email-root > div') as HTMLElement
    const paragraphs = shadow.querySelectorAll('p')
    const font = shadow.querySelector('font') as HTMLElement
    const link = shadow.querySelector('a') as HTMLElement

    expect(contrastRatio(parseRgbOrThrow(div.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(paragraphs[0].style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(paragraphs[1].style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    const fontRgb = parseRgbOrThrow(font.style.color)
    expect(contrastRatio(fontRgb, DARK_BG)).toBeGreaterThanOrEqual(4.5)
    // Hue preserved: still bluish (blue channel > red channel)
    expect(fontRgb.b).toBeGreaterThan(fontRgb.r)

    const linkRgb = parseRgbOrThrow(link.style.color)
    expect(contrastRatio(linkRgb, DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(linkRgb.b).toBeGreaterThan(linkRgb.r)
  })

  it('(c) preserves native dark look for transparent HTML emails with unset text color', async () => {
    const html = '<p>Plain personal message with no colors set.</p><p>Second paragraph.</p>'
    const { shadow } = await renderEmail(html, 'graphite')
    const paragraphs = shadow.querySelectorAll('p')
    expect(paragraphs[0].style.color).toBe('')
    expect(paragraphs[1].style.color).toBe('')
  })

  it('(d) preserves dark-colored buttons, badges, and dark banners with white text', async () => {
    const html = `
      <table style="background-color: #ffffff;">
        <tr>
          <td>
            <p>Click the button below:</p>
            <a href="https://example.com" style="background-color: #1d4ed8; color: #ffffff; padding: 10px 16px;">Verify Email</a>
            <span style="background-color: #111111; color: #ffffff;">PRO</span>
            <div style="background-color: #0f172a;"><p>Banner inheriting white text</p></div>
          </td>
        </tr>
      </table>
    `
    const { shadow } = await renderEmail(html, 'dark')
    const btn = shadow.querySelector('a') as HTMLElement
    const badge = shadow.querySelector('span') as HTMLElement
    const darkBanner = shadow.querySelector('td > div') as HTMLElement

    // Button and badge white text must NOT be darkened
    expect(parseRgbOrThrow(btn.style.color)).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseRgbOrThrow(badge.style.color)).toEqual({ r: 255, g: 255, b: 255 })

    // Nested dark banner inside white card restores light text so it stays readable
    const bannerColor = parseRgbOrThrow(darkBanner.style.color)
    expect(contrastRatio(bannerColor, { r: 15, g: 23, b: 42 })).toBeGreaterThanOrEqual(4.5)
  })

  it('(e) leaves light and paper themes completely untouched', async () => {
    const html = `
      <table style="background-color: #ffffff;">
        <tr><td><p>Unset text on white</p><p style="color: #222222;">Dark text</p></td></tr>
      </table>
    `
    for (const theme of ['light', 'paper'] as ThemeId[]) {
      const { container: c, shadow } = await renderEmail(html, theme)
      const table = shadow.querySelector('table') as HTMLElement
      const darkP = shadow.querySelectorAll('p')[1] as HTMLElement
      expect(table.style.color).toBe('')
      expect(parseRgbOrThrow(darkP.style.color)).toEqual({ r: 34, g: 34, b: 34 })
      // Light-canvas toggle button is not rendered in light themes
      expect(c.querySelector('button[aria-label*="light background"]')).toBeNull()
      await act(async () => root!.unmount())
      root = null
      c.remove()
    }
  })

  it('lifts dark-on-dark blockquote and hr borders in dark mode', async () => {
    const html = `
      <blockquote style="border-left: 2px solid #111111;"><p style="color: #111111;">Quoted</p></blockquote>
      <hr style="border-top: 1px solid #111111;" />
    `
    const { shadow } = await renderEmail(html, 'dark')
    const quote = shadow.querySelector('blockquote') as HTMLElement
    const hr = shadow.querySelector('hr') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(quote.style.borderLeftColor), DARK_BG)).toBeGreaterThan(1.6)
    expect(contrastRatio(parseRgbOrThrow(hr.style.borderTopColor), DARK_BG)).toBeGreaterThan(1.5)
  })

  it('supports per-message light-background toggle in dark mode', async () => {
    const html = '<div style="color: #222222;"><p>Original dark text</p></div>'
    const { container: c, shadow } = await renderEmail(html, 'dark')
    const toggle = c.querySelector('button[aria-label="View message on light background"]') as HTMLButtonElement | null
    expect(toggle).not.toBeNull()

    // In dark mode initially, #222222 was lightened
    const initialDiv = shadow.querySelector('div.email-root > div') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(initialDiv.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // Click toggle -> light canvas, original #222222 preserved
    await act(async () => {
      toggle!.click()
    })
    const lightDiv = shadow.querySelector('div.email-root > div') as HTMLElement
    expect(parseRgbOrThrow(lightDiv.style.color)).toEqual({ r: 34, g: 34, b: 34 })
    const backToggle = c.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement | null
    expect(backToggle).not.toBeNull()
  })
})
