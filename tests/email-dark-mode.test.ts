// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  adaptEmailForDarkMode,
  contrastRatio,
  parseCssColor,
  type Rgb
} from '../src/renderer/src/utils/emailDarkMode'

const DARK_CANVAS: Rgb = { r: 24, g: 30, b: 41 } // #181e29
const WHITE: Rgb = { r: 255, g: 255, b: 255 }

function renderAndAdapt(html: string, hostColor = 'rgb(238, 242, 249)'): HTMLElement {
  const host = document.createElement('div')
  host.style.color = hostColor
  host.innerHTML = html
  document.body.appendChild(host)
  adaptEmailForDarkMode(host, DARK_CANVAS)
  return host
}

function getRgb(el: HTMLElement): Rgb {
  const parsed = parseCssColor(getComputedStyle(el).color)
  if (!parsed) throw new Error(`Could not parse color: ${getComputedStyle(el).color}`)
  return { r: parsed.r, g: parsed.g, b: parsed.b }
}

describe('adaptEmailForDarkMode', () => {
  it('flips light inherited text inside a white card to dark readable text', () => {
    const host = renderAndAdapt(
      '<div id="card" style="background-color: #ffffff"><p id="body">Usage summary text</p></div>'
    )
    const body = host.querySelector('#body') as HTMLElement
    expect(contrastRatio(getRgb(body), WHITE)).toBeGreaterThanOrEqual(4.5)
    host.remove()
  })

  it('lightens inline black Outlook/mobile text on a transparent dark canvas', () => {
    const host = renderAndAdapt(
      '<div id="reply" style="color: #000000">Sometimes we want to limit it to a specific topic.</div>'
    )
    const reply = host.querySelector('#reply') as HTMLElement
    expect(contrastRatio(getRgb(reply), DARK_CANVAS)).toBeGreaterThanOrEqual(4.5)
    host.remove()
  })

  it('lightens dark navy headings on dark canvas while preserving blue hue', () => {
    const host = renderAndAdapt('<h2 id="hdr" style="color: #1e3a5f">Daily Usage</h2>')
    const hdr = host.querySelector('#hdr') as HTMLElement
    const rgb = getRgb(hdr)
    expect(contrastRatio(rgb, DARK_CANVAS)).toBeGreaterThanOrEqual(4.5)
    expect(rgb.b).toBeGreaterThan(rgb.r)
    host.remove()
  })

  it('fixes outer transparent dark text while leaving inner white card with dark text untouched', () => {
    const host = renderAndAdapt(`
      <div id="outer" style="color: #1f1f1f">
        <p id="outer-title">Notes from meeting</p>
        <div id="inner-card" style="background-color: #ffffff; color: #1f1f1f">
          <p id="inner-text">Quick Notes</p>
        </div>
      </div>
    `)
    const outerTitle = host.querySelector('#outer-title') as HTMLElement
    const innerText = host.querySelector('#inner-text') as HTMLElement
    expect(contrastRatio(getRgb(outerTitle), DARK_CANVAS)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(getRgb(innerText), WHITE)).toBeGreaterThanOrEqual(4.5)
    host.remove()
  })

  it('preserves white text on colored CTA buttons (e.g. Substack orange)', () => {
    const host = renderAndAdapt(`
      <div style="color: #363737">
        <h1 id="sub">New free subscriber!</h1>
        <a id="cta" href="https://example.com" style="background-color: #ff6719; color: #ffffff">View dashboard</a>
      </div>
    `)
    const sub = host.querySelector('#sub') as HTMLElement
    const cta = host.querySelector('#cta') as HTMLElement
    expect(contrastRatio(getRgb(sub), DARK_CANVAS)).toBeGreaterThanOrEqual(4.5)
    expect(getRgb(cta)).toEqual({ r: 255, g: 255, b: 255 })
    host.remove()
  })

  it('overrides dark text on nested dark banners inside white cards', () => {
    const host = renderAndAdapt(`
      <div id="white-wrap" style="background-color: #ffffff">
        <p id="white-p">On white</p>
        <div id="dark-banner" style="background-color: #0f3d6e">
          <span id="banner-text">Header</span>
        </div>
      </div>
    `)
    const whiteP = host.querySelector('#white-p') as HTMLElement
    const bannerText = host.querySelector('#banner-text') as HTMLElement
    expect(contrastRatio(getRgb(whiteP), WHITE)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(getRgb(bannerText), { r: 15, g: 61, b: 110 })).toBeGreaterThanOrEqual(4.5)
    host.remove()
  })

  it('darkens light-blue dark-mode links placed inside white cards', () => {
    const host = renderAndAdapt(
      '<div style="background-color: #ffffff"><a id="lnk" href="https://example.com" style="color: #93c5fd">Open</a></div>'
    )
    const lnk = host.querySelector('#lnk') as HTMLElement
    expect(contrastRatio(getRgb(lnk), WHITE)).toBeGreaterThanOrEqual(4.5)
    host.remove()
  })
})
