// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AppSettings, ThemeId } from '../packages/shared/src/types'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  adjustColorForContrast,
  clearEmailDarkModeOverrides,
  contrastRatio,
  isDarkTheme,
  normalizeEmailDarkMode,
  parseCssColor,
  relativeLuminance,
  type DarkModePalette,
  type RGB
} from '../src/renderer/src/utils/emailDarkMode'

const DARK_BG: RGB = { r: 24, g: 30, b: 41 }
const WHITE_BG: RGB = { r: 255, g: 255, b: 255 }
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

  it('resolves theme palette CSS variables from documentElement before populating shadow.innerHTML', async () => {
    document.documentElement.style.setProperty('--bg-main', '#10141c')
    document.documentElement.style.setProperty('--text-primary', '#f0f4fa')
    document.documentElement.style.setProperty('--accent-text', '#7dd3fc')
    document.documentElement.style.setProperty('--border-strong', '#475569')

    const readTargets: Element[] = []
    const origGetComputedStyle = window.getComputedStyle.bind(window)
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      readTargets.push(el)
      return origGetComputedStyle(el, pseudo)
    })

    try {
      const { host, shadow } = await renderEmail('<p style="color: #111111;">Dark text</p>', 'dark')
      // Palette was resolved from documentElement, never from the shadow host
      expect(readTargets[0]).toBe(document.documentElement)
      expect(readTargets).not.toContain(host)

      const baseCss = shadow.querySelector('style')?.textContent || ''
      expect(baseCss).toContain('color: rgb(240, 244, 250)')
      expect(baseCss).toContain('color: rgb(125, 211, 252)')
    } finally {
      spy.mockRestore()
      document.documentElement.style.removeProperty('--bg-main')
      document.documentElement.style.removeProperty('--text-primary')
      document.documentElement.style.removeProperty('--accent-text')
      document.documentElement.style.removeProperty('--border-strong')
    }
  })
})

describe('normalizeEmailDarkMode two-phase & fast-path guarantees', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('matches exact WCAG sRGB luminance formula across all 256 channel values', () => {
    for (let c = 0; c < 256; c++) {
      const s = c / 255
      const expectedLinear = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      expect(relativeLuminance({ r: c, g: c, b: c })).toBeCloseTo(expectedLinear, 12)
    }
    // Verify cached adjustColorForContrast returns fresh copies without cross-call mutation
    const a = adjustColorForContrast({ r: 31, g: 73, b: 125 }, DARK_BG, DARK_PALETTE)
    const b = adjustColorForContrast({ r: 31, g: 73, b: 125 }, DARK_BG, DARK_PALETTE)
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
  })

  it('performs strict two-phase read-then-write normalization with zero reads after the first DOM write', () => {
    const rootEl = document.createElement('div')
    rootEl.innerHTML = `
      <style>
        .dark-copy { color: #111111; }
        .light-card { background-color: #ffffff; }
      </style>
      <div class="light-card">
        <p>Inherited text on white</p>
        <a href="https://example.com">Link on white</a>
        <div style="background-color: #0f172a;"><p>Dark banner inside white card</p></div>
      </div>
      <div class="dark-copy">
        <p style="color: #222222;">Explicit dark text</p>
        <blockquote style="border-left: 2px solid #111111;"><p style="color: #111111;">Quoted</p></blockquote>
        <div style="border: 1px solid #111111;"><p style="color: #111111;">Bordered</p></div>
      </div>
    `
    document.body.appendChild(rootEl)

    const ops: Array<'read' | 'write'> = []
    const origGetComputedStyle = window.getComputedStyle.bind(window)
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty

    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      ops.push('read')
      return origGetComputedStyle(el, pseudo)
    })
    vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty').mockImplementation(function (
      this: CSSStyleDeclaration,
      prop: string,
      value: string | null,
      priority?: string
    ) {
      ops.push('write')
      return origSetProperty.call(this, prop, value, priority)
    })

    try {
      const adjusted = normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      expect(adjusted).toBeGreaterThan(0)

      const firstWriteIdx = ops.indexOf('write')
      const lastReadIdx = ops.lastIndexOf('read')
      expect(firstWriteIdx).toBeGreaterThan(0)
      expect(lastReadIdx).toBeLessThan(firstWriteIdx)

      // Nested dark banner inside white card still recovers light readable ink
      const darkBanner = rootEl.querySelector('div[style*="#0f172a"], div[style*="rgb(15, 23, 42)"]') as HTMLElement
      expect(contrastRatio(parseRgbOrThrow(darkBanner.style.color), { r: 15, g: 23, b: 42 })).toBeGreaterThanOrEqual(4.5)
    } finally {
      rootEl.remove()
    }
  })

  it('checks border*Style !== none/hidden before ever reading layout-dependent computed.border*Width', () => {
    const rootEl = document.createElement('div')
    rootEl.innerHTML = `
      <style>
        .no-border { border-style: none; }
        .hidden-border { border-style: hidden; }
        .solid-border { border-top: 1px solid #111111; }
      </style>
      <div id="none-box" class="no-border">No border</div>
      <table id="hidden-table" class="hidden-border"><tr><td id="hidden-td" class="hidden-border">Cell</td></tr></table>
      <div id="solid-box" class="solid-border">Visible border</div>
    `
    document.body.appendChild(rootEl)

    let forbiddenWidthReads = 0
    let visibleWidthReads = 0
    const origGetComputedStyle = window.getComputedStyle.bind(window)

    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      const real = origGetComputedStyle(el, pseudo)
      const id = (el as HTMLElement).id
      if (id === 'none-box' || id === 'hidden-table' || id === 'hidden-td') {
        const styleVal = id === 'none-box' ? 'none' : 'hidden'
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (
              prop === 'borderTopStyle' ||
              prop === 'borderRightStyle' ||
              prop === 'borderBottomStyle' ||
              prop === 'borderLeftStyle'
            ) {
              return styleVal
            }
            if (
              prop === 'borderTopWidth' ||
              prop === 'borderRightWidth' ||
              prop === 'borderBottomWidth' ||
              prop === 'borderLeftWidth'
            ) {
              forbiddenWidthReads++
              return '0px'
            }
            const value = Reflect.get(target, prop, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }
      if (id === 'solid-box') {
        return new Proxy(real, {
          get(target, prop, _receiver) {
            if (prop === 'borderTopStyle') return 'solid'
            if (prop === 'borderRightStyle' || prop === 'borderBottomStyle' || prop === 'borderLeftStyle') return 'none'
            if (prop === 'borderTopWidth') {
              visibleWidthReads++
              return '1px'
            }
            if (prop === 'borderRightWidth' || prop === 'borderBottomWidth' || prop === 'borderLeftWidth') {
              forbiddenWidthReads++
              return '0px'
            }
            if (prop === 'borderTopColor') return 'rgb(17, 17, 17)'
            const value = Reflect.get(target, prop, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }
      return real
    })

    try {
      normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      expect(forbiddenWidthReads).toBe(0)
      expect(visibleWidthReads).toBe(1)

      const solidBox = rootEl.querySelector('#solid-box') as HTMLElement
      expect(parseRgbOrThrow(solidBox.style.borderTopColor)).toEqual(DARK_PALETTE.border)
    } finally {
      rootEl.remove()
    }
  })

  it('uses the cached inline-style fast path for repeated safe styles and falls back for var(...), border-style/width, and @scope', () => {
    // 1. Repeated safe inline styles avoid per-element getComputedStyle calls
    const fastRoot = document.createElement('div')
    fastRoot.style.color = 'rgb(238, 242, 249)'
    const repeatedStyle = 'font-size: 11pt; font-family: Calibri, sans-serif; color: #1f497d;'
    fastRoot.innerHTML = Array.from({ length: 40 }, (_, i) => `<p style="${repeatedStyle}">Row ${i}</p>`).join('')
    document.body.appendChild(fastRoot)

    const origGetComputedStyle = window.getComputedStyle.bind(window)
    const fastReadEls: Element[] = []
    const fastSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      fastReadEls.push(el)
      return origGetComputedStyle(el, pseudo)
    })

    try {
      const adjusted = normalizeEmailDarkMode(fastRoot, DARK_PALETTE)
      expect(adjusted).toBe(40)
      // Only root itself called getComputedStyle; all 40 <p> nodes used the cached inline-style fast path
      expect(fastReadEls).toEqual([fastRoot])
      const lastP = fastRoot.lastElementChild as HTMLElement
      expect(contrastRatio(parseRgbOrThrow(lastP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    } finally {
      fastSpy.mockRestore()
      fastRoot.remove()
    }

    // 2. var(...) and border-style / border-width inline styles fall back to read-only getComputedStyle
    const fallbackInlineRoot = document.createElement('div')
    fallbackInlineRoot.innerHTML = `
      <p id="var-p" style="color: var(--custom-ink);">Var text</p>
      <div id="border-div" style="border-style: solid; border-width: 1px; border-color: #111111;">Bordered</div>
      <p id="plain-p" style="color: #111111;">Plain dark</p>
    `
    document.body.appendChild(fallbackInlineRoot)

    const inlineReadEls: Element[] = []
    const inlineSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      inlineReadEls.push(el)
      return origGetComputedStyle(el, pseudo)
    })

    try {
      normalizeEmailDarkMode(fallbackInlineRoot, DARK_PALETTE)
      const varP = fallbackInlineRoot.querySelector('#var-p') as HTMLElement
      const borderDiv = fallbackInlineRoot.querySelector('#border-div') as HTMLElement
      const plainP = fallbackInlineRoot.querySelector('#plain-p') as HTMLElement

      expect(inlineReadEls).toContain(varP)
      expect(inlineReadEls).toContain(borderDiv)
      expect(inlineReadEls).not.toContain(plainP)
      expect(parseRgbOrThrow(borderDiv.style.borderTopColor)).toEqual(DARK_PALETTE.border)
      expect(contrastRatio(parseRgbOrThrow(plainP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    } finally {
      inlineSpy.mockRestore()
      fallbackInlineRoot.remove()
    }

    // 3. @scope stylesheets fall back to read-only getComputedStyle without selector loops
    const scopeRoot = document.createElement('div')
    scopeRoot.innerHTML = `
      <style>@scope { .scoped { color: #111111; } }</style>
      <p id="scoped-p" class="scoped" style="color: #111111;">Scoped dark</p>
    `
    document.body.appendChild(scopeRoot)

    const scopeReadEls: Element[] = []
    const scopeSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      scopeReadEls.push(el)
      return origGetComputedStyle(el, pseudo)
    })

    try {
      normalizeEmailDarkMode(scopeRoot, DARK_PALETTE)
      const scopedP = scopeRoot.querySelector('#scoped-p') as HTMLElement
      expect(scopeReadEls).toContain(scopedP)
      expect(contrastRatio(parseRgbOrThrow(scopedP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    } finally {
      scopeSpy.mockRestore()
      scopeRoot.remove()
    }
  })

  it('falls back to read-only getComputedStyle without querySelectorAll loops when stylesheets exceed 40 rules', () => {
    const rootEl = document.createElement('div')
    const rules = Array.from({ length: 45 }, (_, i) => `.r${i} { color: #111111; }`).join('\n')
    rootEl.innerHTML = `
      <style>
        ${rules}
        .light-panel { background-color: #ffffff; }
      </style>
      <div id="panel" class="light-panel"><p id="panel-p">Panel copy</p></div>
      <p id="styled-p" class="r44">Dark styled copy</p>
    `
    document.body.appendChild(rootEl)

    const qsaSelectors: string[] = []
    const origQsa = rootEl.querySelectorAll.bind(rootEl)
    const qsaSpy = vi.spyOn(rootEl, 'querySelectorAll').mockImplementation((sel: string) => {
      qsaSelectors.push(sel)
      return origQsa(sel)
    })

    try {
      normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      // Must NOT run querySelectorAll for any of the 46 stylesheet rules
      expect(qsaSelectors.some((s) => s.includes('.r0') || s.includes('.r44') || s.includes('.light-panel'))).toBe(false)

      const panel = rootEl.querySelector('#panel') as HTMLElement
      const styledP = rootEl.querySelector('#styled-p') as HTMLElement
      expect(contrastRatio(parseRgbOrThrow(panel.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(parseRgbOrThrow(styledP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    } finally {
      qsaSpy.mockRestore()
      rootEl.remove()
    }
  })

  it('produces identical normalized colors between the inline-style fast path and full read-only getComputedStyle fallback, including .eb-quote-content', () => {
    const sharedBody = `
      <div style="color: #222222;">
        <p style="font-size: 11pt; color: #000000;">Black text</p>
        <p style="font-size: 11pt; color: #000000;">Repeated black text</p>
        <p style="color: #555555;">Muted dark gray</p>
        <font color="#1f497d">Outlook navy</font>
        <a href="https://example.com" style="color: #0000ee;">Blue link</a>
      </div>
      <table style="background-color: #ffffff; border-collapse: collapse;">
        <tr>
          <td style="border-bottom: 1px solid #ffffff;">
            <h2 style="color: #111111;">Card Title</h2>
            <p>Inherited dark ink on white</p>
            <a href="https://example.com">Card link</a>
            <a href="https://example.com" style="background-color: #1d4ed8; color: #ffffff;">CTA Button</a>
            <div style="background-color: #0f172a;"><p>Nested dark banner</p></div>
          </td>
        </tr>
      </table>
      <table bgcolor="ffffff"><tr><td><p>Legacy white table</p></td></tr></table>
      <div style="background-image: url('https://cdn.example.com/banner.jpg'); background-color: #f8fafc;">
        <p style="color: #ffffff;">Hero overlay text</p>
        <div style="background-color: #ffffff;"><p style="color: #f1f5f9;">Opaque child card</p></div>
      </div>
      <div style="border: 1px solid #111111;">Dark border box</div>
      <blockquote style="border-left: 2px solid #111111;"><p style="color: #111111;">Quoted</p></blockquote>
      <hr style="border-top: 1px solid #111111;" />
      <div style="display: none;"><p style="color: #111111;">Hidden</p></div>
      <div class="eb-quote-content" hidden style="display: none;"><p style="color: #111111;">Collapsed quote</p></div>
    `

    // Copy 1: uses fast path (no >40 rules)
    const fastHost = document.createElement('div')
    const fastShadow = fastHost.attachShadow({ mode: 'open' })
    fastShadow.innerHTML = `<div class="email-root">${sharedBody}</div>`
    document.body.appendChild(fastHost)

    // Copy 2: forces full read-only getComputedStyle fallback via 45 non-matching rules
    const fallbackRules = Array.from({ length: 45 }, (_, i) => `.unused-rule-${i} { margin: 0; }`).join('\n')
    const fallbackHost = document.createElement('div')
    const fallbackShadow = fallbackHost.attachShadow({ mode: 'open' })
    fallbackShadow.innerHTML = `<div class="email-root"><style>${fallbackRules}</style>${sharedBody}</div>`
    document.body.appendChild(fallbackHost)

    try {
      const fastRoot = fastShadow.querySelector('.email-root') as HTMLElement
      const fallbackRoot = fallbackShadow.querySelector('.email-root') as HTMLElement

      const fastCount = normalizeEmailDarkMode(fastRoot, DARK_PALETTE)
      const fallbackCount = normalizeEmailDarkMode(fallbackRoot, DARK_PALETTE)
      expect(fastCount).toBe(fallbackCount)

      const fastEls = Array.from(fastRoot.querySelectorAll('*')).filter((el) => el.tagName !== 'STYLE') as HTMLElement[]
      const fallbackEls = Array.from(fallbackRoot.querySelectorAll('*')).filter(
        (el) => el.tagName !== 'STYLE'
      ) as HTMLElement[]
      expect(fastEls.length).toBe(fallbackEls.length)

      const props = ['color', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'] as const
      for (let i = 0; i < fastEls.length; i++) {
        const a = fastEls[i]
        const b = fallbackEls[i]
        const csA = window.getComputedStyle(a)
        const csB = window.getComputedStyle(b)
        for (const prop of props) {
          expect(a.style[prop]).toBe(b.style[prop])
          expect(csA[prop]).toBe(csB[prop])
        }
      }

      // Collapsed .eb-quote-content IS normalized so expanding it after a Light->Dark toggle is readable,
      // while genuinely hidden author content (<div style="display: none;">) stays untouched.
      const hiddenQuoteP = fastRoot.querySelector('.eb-quote-content p') as HTMLElement
      expect(contrastRatio(parseRgbOrThrow(hiddenQuoteP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
      const hiddenAuthorP = fastRoot.querySelector('div[style*="display: none"]:not(.eb-quote-content) p') as HTMLElement
      expect(parseRgbOrThrow(hiddenAuthorP.style.color)).toEqual({ r: 17, g: 17, b: 17 })
    } finally {
      fastHost.remove()
      fallbackHost.remove()
    }
  })

  it('records original inline values/priorities in WeakMap, restores cleanly via clearEmailDarkModeOverrides, and replays cached writes on same-palette toggle back', () => {
    const rootEl = document.createElement('div')
    rootEl.style.color = 'rgb(238, 242, 249)'
    rootEl.innerHTML = `
      <p id="imp-dark" style="color: #222222 !important; font-size: 14px;">Important dark</p>
      <p id="plain-dark" style="color: #111111;">Plain dark</p>
      <table id="white-card" style="background-color: #ffffff;"><tr><td><p>Unset ink</p></td></tr></table>
      <blockquote id="quote" style="border-left: 2px solid #111111;"><p style="color: #111111;">Quoted</p></blockquote>
    `
    document.body.appendChild(rootEl)

    try {
      const impDark = rootEl.querySelector('#imp-dark') as HTMLElement
      const plainDark = rootEl.querySelector('#plain-dark') as HTMLElement
      const whiteCard = rootEl.querySelector('#white-card') as HTMLElement
      const quote = rootEl.querySelector('#quote') as HTMLElement

      // First dark-mode pass
      const firstCount = normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      expect(firstCount).toBeGreaterThanOrEqual(4)
      const darkImpColor = impDark.style.color
      const darkCardColor = whiteCard.style.color
      const darkQuoteBorder = quote.style.borderLeftColor
      expect(contrastRatio(parseRgbOrThrow(darkImpColor), DARK_BG)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(parseRgbOrThrow(darkCardColor), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
      expect(parseRgbOrThrow(darkQuoteBorder)).toEqual(DARK_PALETTE.border)

      // Dark -> Light restores exact original inline values and priorities
      const restored = clearEmailDarkModeOverrides(rootEl)
      expect(restored).toBeGreaterThanOrEqual(5)
      expect(parseRgbOrThrow(impDark.style.color)).toEqual({ r: 34, g: 34, b: 34 })
      expect(impDark.style.getPropertyPriority('color')).toBe('important')
      expect(impDark.style.fontSize).toBe('14px')
      expect(parseRgbOrThrow(plainDark.style.color)).toEqual({ r: 17, g: 17, b: 17 })
      expect(plainDark.style.getPropertyPriority('color')).toBe('')
      expect(whiteCard.style.color).toBe('')
      expect(parseRgbOrThrow(quote.style.borderLeftColor)).toEqual({ r: 17, g: 17, b: 17 })

      // Calling clear again is a safe no-op
      expect(clearEmailDarkModeOverrides(rootEl)).toBe(0)

      // Light -> Dark with the exact same palette replays cached writes with ZERO getComputedStyle reads
      const getCsSpy = vi.spyOn(window, 'getComputedStyle')
      const replayCount = normalizeEmailDarkMode(rootEl, DARK_PALETTE)
      expect(replayCount).toBe(firstCount)
      expect(getCsSpy).not.toHaveBeenCalled()
      expect(impDark.style.color).toBe(darkImpColor)
      expect(whiteCard.style.color).toBe(darkCardColor)
      expect(quote.style.borderLeftColor).toBe(darkQuoteBorder)
      getCsSpy.mockRestore()

      // Switching to a different dark palette (black) restores originals first and applies the new palette
      const blackPalette: DarkModePalette = {
        bg: { r: 11, g: 13, b: 17 },
        text: { r: 244, g: 247, b: 251 },
        mutedText: { r: 154, g: 165, b: 182 },
        accentText: { r: 96, g: 165, b: 250 },
        border: { r: 78, g: 88, b: 108 }
      }
      normalizeEmailDarkMode(rootEl, blackPalette)
      expect(parseRgbOrThrow(impDark.style.color)).toEqual(blackPalette.text)
      expect(parseRgbOrThrow(quote.style.borderLeftColor)).toEqual(blackPalette.border)

      // Clearing after palette switch still restores the true original inline styles
      clearEmailDarkModeOverrides(rootEl)
      expect(parseRgbOrThrow(impDark.style.color)).toEqual({ r: 34, g: 34, b: 34 })
      expect(impDark.style.getPropertyPriority('color')).toBe('important')
      expect(whiteCard.style.color).toBe('')
    } finally {
      rootEl.remove()
    }
  })
})

describe('EmailHtmlBody Shadow DOM reuse across theme, canvas, and font changes', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  afterEach(async () => {
    vi.restoreAllMocks()
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
    document.documentElement.removeAttribute('data-theme')
    useAppStore.setState({ settings: null })
  })

  async function mountEmail(html: string, theme: ThemeId = 'dark', fontFamily?: string) {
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
      root!.render(React.createElement(EmailHtmlBody, { html, fontFamily }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)!
    const shadow = host.shadowRoot!
    return { container, host, shadow }
  }

  it('reuses Shadow DOM on Light -> Dark -> Light round-trips, preserves original inline styles, and keeps expanded quotes open', async () => {
    const html = `
      <div id="reply" style="color: #222222 !important; font-weight: 500;">Latest reply</div>
      <table id="card" style="background-color: #ffffff;"><tr><td><p>Card body</p></td></tr></table>
      <div class="gmail_quote">
        <div class="gmail_attr">On Mon, Jan 5, 2026 Alex wrote:</div>
        <blockquote style="border-left: 2px solid #111111;">
          <p id="quoted-text" style="color: #111111;">Earlier quoted text</p>
        </blockquote>
      </div>
    `
    // Start in light app theme (email is un-normalized and quote is collapsed)
    const { host, shadow } = await mountEmail(html, 'light')
    const initialEmailRoot = shadow.querySelector('.email-root') as HTMLElement
    const initialReply = shadow.querySelector('#reply') as HTMLElement
    const initialCard = shadow.querySelector('#card') as HTMLElement
    const initialQuoteToggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const initialQuoteContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const initialQuotedP = shadow.querySelector('#quoted-text') as HTMLElement

    expect(initialQuoteContent.hidden).toBe(true)
    expect(parseRgbOrThrow(initialReply.style.color)).toEqual({ r: 34, g: 34, b: 34 })
    expect(initialReply.style.getPropertyPriority('color')).toBe('important')
    expect(initialCard.style.color).toBe('')
    expect(parseRgbOrThrow(initialQuotedP.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Switch app theme Light -> Dark (while quote is STILL collapsed)
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      useAppStore.setState({
        settings: {
          theme: 'dark',
          uiTheme: 'everybox',
          privacy: { blockRemoteImages: false, trustedImageSenders: [] }
        } as unknown as AppSettings
      })
    })

    // Exact same Shadow DOM nodes reused (no innerHTML tear-down / re-parse)
    expect(shadow.querySelector('.email-root')).toBe(initialEmailRoot)
    expect(shadow.querySelector('#reply')).toBe(initialReply)
    expect(shadow.querySelector('.eb-quote-toggle')).toBe(initialQuoteToggle)
    expect(shadow.querySelector('.eb-quote-content')).toBe(initialQuoteContent)

    // Visible main body is normalized immediately; hidden collapsed quote stays deferred until expanded
    expect(contrastRatio(parseRgbOrThrow(initialReply.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(initialCard.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
    expect(initialQuoteContent.getAttribute('data-eb-quote-deferred')).toBe('true')
    // Toggle button inline styles were not polluted by dark-mode normalization
    expect(initialQuoteToggle.style.color).toBe('')

    // User expands the quoted reply -> runs containment & dark-mode normalization while visible
    await act(async () => {
      initialQuoteToggle.click()
    })
    expect(initialQuoteContent.hidden).toBe(false)
    expect(initialQuoteToggle.getAttribute('aria-expanded')).toBe('true')
    expect(contrastRatio(parseRgbOrThrow(initialQuotedP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // Toggle per-message canvas Dark -> Light via the toolbar button
    const toLightBtn = container.querySelector(
      'button[aria-label="View message on light background"]'
    ) as HTMLButtonElement
    expect(toLightBtn).not.toBeNull()
    await act(async () => {
      toLightBtn.click()
    })

    // Same Shadow DOM nodes, expanded quote preserved, AND original inline styles/priorities restored
    expect(shadow.querySelector('.email-root')).toBe(initialEmailRoot)
    expect(initialQuoteContent.hidden).toBe(false)
    expect(initialQuoteToggle.getAttribute('aria-expanded')).toBe('true')
    expect(parseRgbOrThrow(initialReply.style.color)).toEqual({ r: 34, g: 34, b: 34 })
    expect(initialReply.style.getPropertyPriority('color')).toBe('important')
    expect(initialReply.style.fontWeight).toBe('500')
    expect(initialCard.style.color).toBe('')
    expect(parseRgbOrThrow(initialQuotedP.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Toggle back Light -> Dark and change fontFamily — still reuses Shadow DOM and keeps quote expanded
    const toDarkBtn = container.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement
    expect(toDarkBtn).not.toBeNull()
    await act(async () => {
      toDarkBtn.click()
    })
    expect(shadow.querySelector('.email-root')).toBe(initialEmailRoot)
    expect(initialQuoteContent.hidden).toBe(false)
    expect(contrastRatio(parseRgbOrThrow(initialReply.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(initialQuotedP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // Changing fontFamily updates CSS variable in place without rebuilding Shadow DOM or collapsing quote
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html, fontFamily: 'Georgia, serif' }))
    })
    expect(shadow.querySelector('.email-root')).toBe(initialEmailRoot)
    expect(initialQuoteContent.hidden).toBe(false)
    expect(host.style.getPropertyValue('--email-font-family')).toBe('Georgia, serif')
  })

  it('normalizes collapsed quotes when a designed newsletter opens on light paper card and toggles to dark background', async () => {
    // Nested presentation tables with light cards trigger light paper card by default,
    // while the outer body stays transparent so toggling to Dark background exposes DARK_BG
    // behind the collapsed quote.
    const newsletterWithQuote = `
      <html>
        <body>
          <table role="presentation" width="600" bgcolor="#ffffff" cellpadding="0" cellspacing="0">
            <tr>
              <td>
                <table width="100%">
                  <tr>
                    <td bgcolor="#ffffff"><p style="color: #222222;">Newsletter intro</p></td>
                    <td bgcolor="#ffffff"><p style="color: #333333;">Second column</p></td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
          <div class="gmail_quote">
            <div class="gmail_attr">On Tue, Jan 6, 2026 Sam wrote:</div>
            <blockquote><p id="newsletter-quote" style="color: #111111;">Quoted dark text</p></blockquote>
          </div>
        </body>
      </html>
    `
    const { container: c, shadow } = await mountEmail(newsletterWithQuote, 'dark')
    // Starts in light paper card mode
    expect(c.querySelector('[data-paper-card="true"]')).not.toBeNull()
    const emailRoot = shadow.querySelector('.email-root') as HTMLElement
    const quoteContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const quotedP = shadow.querySelector('#newsletter-quote') as HTMLElement
    expect(quoteContent.hidden).toBe(true)
    expect(parseRgbOrThrow(quotedP.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Toggle to Dark background without rebuilding Shadow DOM
    const toDarkBtn = c.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement
    await act(async () => {
      toDarkBtn.click()
    })

    expect(shadow.querySelector('.email-root')).toBe(emailRoot)
    // Expand the deferred collapsed quote -> immediately normalized while visible
    const quoteToggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    await act(async () => {
      quoteToggle.click()
    })
    expect(quoteContent.hidden).toBe(false)
    expect(contrastRatio(parseRgbOrThrow(quotedP.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // Toggle back to Light paper card -> restores original #111111 without rebuilding Shadow DOM
    const toLightBtn = c.querySelector('button[aria-label="View message on light background"]') as HTMLButtonElement
    await act(async () => {
      toLightBtn.click()
    })
    expect(shadow.querySelector('.email-root')).toBe(emailRoot)
    expect(parseRgbOrThrow(quotedP.style.color)).toEqual({ r: 17, g: 17, b: 17 })
  })
})
