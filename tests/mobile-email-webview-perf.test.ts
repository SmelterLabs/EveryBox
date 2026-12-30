// @vitest-environment jsdom
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'
import {
  buildEmailDocument,
  DARK_MODE_BG_CLASS,
  DARK_MODE_FG_CLASS,
  resolveWebViewHeight
} from '../apps/mobile/src/components/emailDocument'
import { EVERYBOX_THEMES } from '../packages/shared/src/themes'

const darkTheme = EVERYBOX_THEMES.dark
const lightTheme = EVERYBOX_THEMES.light
const nonce = 'test-nonce-perf'

function parseDoc(
  html: string,
  opts: { theme?: typeof darkTheme; forceLightCanvas?: boolean; allowRemoteImages?: boolean } = {}
) {
  const built = buildEmailDocument(html, {
    allowRemoteImages: opts.allowRemoteImages ?? false,
    nonce,
    theme: opts.theme ?? darkTheme,
    forceLightCanvas: opts.forceLightCanvas ?? false
  })
  const doc = new DOMParser().parseFromString(built.documentHtml, 'text/html')
  return { ...built, doc, root: doc.getElementById('eb-root') as HTMLElement }
}

/**
 * Executes the nonce-guarded inline resize script from buildEmailDocument in an isolated
 * simulated WebView environment where posting `{ height }` updates `window.innerHeight`
 * via `resolveWebViewHeight` and triggers ResizeObserver callbacks.
 */
function runResizeHarness(
  html: string,
  opts: {
    initialWebViewHeight?: number
    getRootBoxHeight: (winH: number) => number
    getRangeHeight?: (winH: number) => number
    getRootScrollHeight?: (winH: number) => number
    onWebViewHeightChange?: (nextH: number, triggerResize: () => void) => void
  }
) {
  const { documentHtml } = buildEmailDocument(html, {
    allowRemoteImages: true,
    nonce,
    theme: darkTheme
  })
  const scriptMatch = new RegExp(`<script nonce="${nonce}">([\\s\\S]*?)</script>`).exec(documentHtml)
  expect(scriptMatch).not.toBeNull()
  const scriptBody = scriptMatch![1]

  const postedHeights: number[] = []
  let webViewHeight = opts.initialWebViewHeight ?? 140
  let resizeCallback: (() => void) | null = null
  const imgListeners: Record<string, Array<() => void>> = {}
  const domContentLoadedListeners: Array<() => void> = []
  const loadListeners: Array<() => void> = []

  const fakeImg = {
    addEventListener: (ev: string, fn: () => void) => {
      ;(imgListeners[ev] ??= []).push(fn)
    }
  }
  const fakeRoot = {
    firstChild: {},
    getBoundingClientRect: () => ({
      top: 0,
      height: opts.getRootBoxHeight(webViewHeight)
    }),
    get scrollHeight() {
      return (opts.getRootScrollHeight ?? opts.getRootBoxHeight)(webViewHeight)
    }
  }
  const fakeDocument = {
    getElementById: (id: string) => (id === 'eb-root' ? fakeRoot : null),
    querySelectorAll: (sel: string) => (sel === 'img' ? [fakeImg] : []),
    createRange: () => ({
      selectNodeContents: () => undefined,
      getBoundingClientRect: () => {
        const h = (opts.getRangeHeight ?? opts.getRootBoxHeight)(webViewHeight)
        return { top: 0, bottom: h, height: h }
      }
    }),
    addEventListener: (ev: string, fn: () => void) => {
      if (ev === 'DOMContentLoaded') domContentLoadedListeners.push(fn)
    }
  }
  const fakeWindow = {
    get innerHeight() {
      return webViewHeight
    },
    addEventListener: (ev: string, fn: () => void) => {
      if (ev === 'load') loadListeners.push(fn)
    },
    ReactNativeWebView: {
      postMessage: (raw: string) => {
        const msg = JSON.parse(raw) as { height?: number }
        if (typeof msg.height !== 'number') return
        postedHeights.push(msg.height)
        const next = resolveWebViewHeight(webViewHeight, msg.height)
        if (next !== webViewHeight) {
          webViewHeight = next
          opts.onWebViewHeightChange?.(next, () => resizeCallback?.())
        }
      }
    }
  }

  class FakeResizeObserver {
    constructor(cb: () => void) {
      resizeCallback = cb
    }
    observe() {}
  }

  const fn = new Function(
    'window',
    'document',
    'ResizeObserver',
    'setTimeout',
    scriptBody
  ) as (w: unknown, d: unknown, ro: unknown, st: unknown) => void
  fn(fakeWindow, fakeDocument, FakeResizeObserver, () => 0)

  const fireDomReady = () => {
    for (const cb of domContentLoadedListeners) cb()
  }
  const fireLoad = () => {
    for (const cb of loadListeners) cb()
  }
  const fireImageLoad = () => {
    for (const cb of imgListeners.load ?? []) cb()
  }
  const fireResizeObserver = () => {
    resizeCallback?.()
  }

  return {
    postedHeights,
    getWebViewHeight: () => webViewHeight,
    fireDomReady,
    fireLoad,
    fireImageLoad,
    fireResizeObserver
  }
}

describe('mobile WebView 100vh / ResizeObserver non-runaway behavior', () => {
  it('neutralizes vh/dvh/svh/lvh units in style blocks and inline styles without corrupting URLs or class names', () => {
    const html =
      '<style>' +
      '.hero { min-height: 100vh; height: 100dvh; max-height: 100svh; padding-top: 5lvh; }' +
      '.col-100vh { background-image: url(https://cdn.example/100vh.png); height: calc(100vh - 20px); }' +
      '</style>' +
      '<div class="col-100vh" style="min-height: 100vh; height: 80vh; margin-top: 4vh">Hello</div>'

    const { root, documentHtml } = parseDoc(html, { allowRemoteImages: true })
    const styleText = root.querySelector('style')?.textContent ?? ''
    expect(styleText).toContain('min-height: 0')
    expect(styleText).toContain('height: auto')
    expect(styleText).toContain('max-height: auto')
    expect(styleText).toContain('padding-top: 0px')
    expect(styleText).toContain('calc(0px - 20px)')
    // Must not corrupt URLs or class names containing "100vh"
    expect(styleText).toContain('.col-100vh')
    expect(styleText).toContain('https://cdn.example/100vh.png')

    const divStyle = root.querySelector('div')?.getAttribute('style') ?? ''
    expect(divStyle).toContain('min-height: 0')
    expect(divStyle).toContain('height: auto')
    expect(divStyle).toContain('margin-top: 0px')
    expect(divStyle).not.toMatch(/\d+vh\b/i)

    // Trailing override always resets html/body/#eb-root height to auto / min-height 0
    expect(documentHtml).toContain('html, body, #eb-root {')
    expect(documentHtml).toContain('height: auto !important;')
    expect(documentHtml).toContain('min-height: 0 !important;')
  })

  it('handles adversarial digit runs before vh in linear time', () => {
    const hostile = `<style>.a{height:${'0'.repeat(300_000)}x;min-height:${'9'.repeat(200_000)}vh}</style><p>ok</p>`
    const started = Date.now()
    const { root } = parseDoc(hostile)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(root.textContent).toContain('ok')
  })

  it('produces zero runaway posts for a 100vh / height:100% email and stays at 140 px', () => {
    const harness = runResizeHarness(
      '<style>html,body{height:100%!important}</style><div style="min-height:100vh;height:100%"><p>Short email</p></div>',
      {
        initialWebViewHeight: 140,
        getRootBoxHeight: () => 140,
        onWebViewHeightChange: (_next, triggerResize) => triggerResize()
      }
    )

    harness.fireDomReady()
    harness.fireLoad()
    // Repeated ResizeObserver ticks at the same content height must produce no additional posts
    for (let k = 0; k < 20; k++) harness.fireResizeObserver()

    expect(harness.postedHeights).toEqual([140])
    expect(harness.getWebViewHeight()).toBe(140)
  })

  it('breaks even a synthetic viewport-coupled runaway growth loop well below the 24,000 px cap', () => {
    // Simulates a pathological layout where root always stretches to window.innerHeight + 16
    let simulatedSteps = 0
    const harness = runResizeHarness('<div>Runaway test</div>', {
      initialWebViewHeight: 140,
      getRootBoxHeight: (winH) => (simulatedSteps === 0 ? 156 : winH),
      onWebViewHeightChange: (_next, triggerResize) => {
        if (simulatedSteps < 50) {
          simulatedSteps++
          // Pretend viewport grew by +16 and root tracked window.innerHeight identically
          triggerResize()
        }
      }
    })

    harness.fireDomReady()
    expect(harness.postedHeights.length).toBeLessThanOrEqual(4)
    expect(harness.getWebViewHeight()).toBeLessThan(300)
  })

  it('still resizes cleanly on legitimate content growth (image load and quote expand) without looping', () => {
    let contentHeight = 140
    const harness = runResizeHarness(
      '<div><p>Intro</p><img src="https://cdn.example/photo.jpg"><blockquote>Quoted</blockquote></div>',
      {
        initialWebViewHeight: 140,
        getRootBoxHeight: () => contentHeight,
        onWebViewHeightChange: (_next, triggerResize) => {
          // Real WebView fires ResizeObserver when WebView resizes; contentHeight stays constant
          triggerResize()
        }
      }
    )

    harness.fireDomReady()
    expect(harness.postedHeights).toEqual([140])
    expect(harness.getWebViewHeight()).toBe(140)

    // 1. Remote image finishes loading -> content grows from 140 px to 580 px
    contentHeight = 580
    harness.fireImageLoad()
    expect(harness.getWebViewHeight()).toBe(580)
    expect(harness.postedHeights).toEqual([140, 580])

    // 2. Quoted thread expands -> content grows from 580 px to 1640 px
    contentHeight = 1640
    harness.fireResizeObserver()
    expect(harness.getWebViewHeight()).toBe(1640)
    expect(harness.postedHeights).toEqual([140, 580, 1640])

    // 3. Subsequent ResizeObserver notifications at 1640 px are no-ops (no runaway posts)
    for (let k = 0; k < 10; k++) harness.fireResizeObserver()
    expect(harness.postedHeights).toEqual([140, 580, 1640])
  })

  it('resolveWebViewHeight clamps without +16 feedback and SandboxedEmailView keeps +16 padding on the outer container', () => {
    expect(resolveWebViewHeight(140, 140)).toBe(140)
    expect(resolveWebViewHeight(140, 141)).toBe(140) // 1 px deadband
    expect(resolveWebViewHeight(140, 142)).toBe(142) // no +16 added
    expect(resolveWebViewHeight(140, 52)).toBe(60) // clamped to 60 min
    expect(resolveWebViewHeight(140, 30)).toBe(140) // ignored <= 40
    expect(resolveWebViewHeight(140, Number.NaN)).toBe(140)
    expect(resolveWebViewHeight(140, 99999)).toBe(24000)

    const viewSrc = readFileSync(
      resolve(__dirname, '../apps/mobile/src/components/SandboxedEmailView.tsx'),
      'utf8'
    )
    expect(viewSrc).toContain('paddingBottom: 16')
    expect(viewSrc).toContain('resolveWebViewHeight(')
    expect(viewSrc).not.toContain('message.height + 16')
  })
})

describe('mobile emailDocument: hoisted decoder, linkify fast-path, and 2-class dark-mode CSS parity', () => {
  it('maintains exact linkify parity across entity-encoded URLs and leaves no state behind in the hoisted EntityDecoder', () => {
    // First call contains malformed/truncated entities
    const malformed = parseDoc('<p>Broken &amp &unknown; &#xD800; text</p>')
    expect(malformed.root.querySelectorAll('a')).toHaveLength(0)
    expect(malformed.root.textContent).toContain('Broken & &unknown;')

    // Subsequent calls decode numeric & named entities inside bare links accurately
    const numericScheme = parseDoc('<p>Visit &#104;ttps://example.com/a and &#x77;ww.example.com/b</p>')
    expect(
      Array.from(numericScheme.root.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])
    ).toEqual([
      ['https://example.com/a', 'https://example.com/a'],
      ['www.example.com/b', 'https://www.example.com/b']
    ])

    const namedEntities = parseDoc('<p>See https&colon;&sol;&sol;example&period;com/path?x=1&amp;y=2 now</p>')
    expect(
      Array.from(namedEntities.root.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])
    ).toEqual([['https://example.com/path?x=1&y=2', 'https://example.com/path?x=1&y=2']])

    // Plain entity text with no URLs stays untouched without linkifying
    const plainEntities = parseDoc('<p>&nbsp;&copy; 2026 Acme &amp; Co.</p>')
    expect(plainEntities.root.querySelectorAll('a')).toHaveLength(0)
    expect(plainEntities.root.textContent).toContain('2026 Acme & Co.')
  })

  it('replaces the 55 [style*=... i] rules with 2 direct classes (.eb-dm-bg and .eb-dm-fg) in dark mode', () => {
    const sampleHtml = [
      '<table bgcolor="#FFFFFF"><tr>',
      '<td bgcolor="#f8f9fa" class="cell">Light bgcolor</td>',
      '<td style="background:#fff; color:#000" class="hero">Both</td>',
      '<td style="background-color: rgb(255, 255, 255)">RGB white</td>',
      '<td style="background-color: rgb(250, 250, 250)">RGB 250</td>',
      '<td style="background-color: rgb(245, 245, 245)">RGB 24x</td>',
      '<td style="background-color: #f3f4f6">Hex #f</td>',
      '<td style="background: white">Named white</td>',
      '<td style="color: #333333">Dark hex</td>',
      '<td style="color: #212529">Bootstrap dark</td>',
      '<td style="color: black">Named black</td>',
      '<td style="color: rgb(0, 0, 0)">RGB 0</td>',
      '<td style="color: rgb(42, 42, 42)">RGB 4x</td>',
      '<td><font color="#222222">Legacy dark font</font></td>',
      '<td style="background-color: #1e293b; color: #38bdf8; border-color: #333">Already dark</td>',
      '</tr></table>'
    ].join('')

    const { documentHtml, root } = parseDoc(sampleHtml, { theme: darkTheme })

    // Zero [style*= attribute selectors remain in the document's CSS
    expect(documentHtml).not.toContain('[style*=')
    expect(documentHtml).not.toContain('[bgcolor=')
    expect(documentHtml).not.toContain('font[color=')
    expect(documentHtml).toContain(`#eb-root .${DARK_MODE_BG_CLASS}`)
    expect(documentHtml).toContain(`#eb-root .${DARK_MODE_FG_CLASS}`)

    expect(root.querySelector('table')?.classList.contains(DARK_MODE_BG_CLASS)).toBe(true)

    const cells = Array.from(root.querySelectorAll('td'))
    // cell 0: bgcolor="#f8f9fa" + existing class="cell" merged into one class attribute
    expect(cells[0].classList.contains('cell')).toBe(true)
    expect(cells[0].classList.contains(DARK_MODE_BG_CLASS)).toBe(true)
    expect(cells[0].classList.contains(DARK_MODE_FG_CLASS)).toBe(false)

    // cell 1: both light background and dark text + existing class="hero"
    expect(cells[1].classList.contains('hero')).toBe(true)
    expect(cells[1].classList.contains(DARK_MODE_BG_CLASS)).toBe(true)
    expect(cells[1].classList.contains(DARK_MODE_FG_CLASS)).toBe(true)

    // cells 2..6: all light background variants get eb-dm-bg
    for (let idx = 2; idx <= 6; idx++) {
      expect(cells[idx].classList.contains(DARK_MODE_BG_CLASS), `cell ${idx}`).toBe(true)
    }

    // cells 7..11: all dark text variants get eb-dm-fg
    for (let idx = 7; idx <= 11; idx++) {
      expect(cells[idx].classList.contains(DARK_MODE_FG_CLASS), `cell ${idx}`).toBe(true)
    }

    // cell 12: <font color="#222222"> gets eb-dm-fg
    expect(root.querySelector('font')?.classList.contains(DARK_MODE_FG_CLASS)).toBe(true)

    // cell 13: dark background + bright blue text + dark border-color gets NEITHER class
    expect(cells[13].classList.contains(DARK_MODE_BG_CLASS)).toBe(false)
    expect(cells[13].classList.contains(DARK_MODE_FG_CLASS)).toBe(false)

    // In light theme or forceLightCanvas, no dark-mode classes or rules are emitted
    for (const opts of [
      { theme: lightTheme, forceLightCanvas: false },
      { theme: darkTheme, forceLightCanvas: true }
    ]) {
      const lightRes = parseDoc(sampleHtml, opts)
      expect(lightRes.documentHtml).not.toContain(`.${DARK_MODE_BG_CLASS}`)
      expect(lightRes.documentHtml).not.toContain(`.${DARK_MODE_FG_CLASS}`)
      expect(lightRes.root.querySelector(`.${DARK_MODE_BG_CLASS}, .${DARK_MODE_FG_CLASS}`)).toBeNull()
    }
  })

  it('sanitizes a 300 KB dark-mode newsletter table rapidly in a single pass', () => {
    const row =
      '<tr><td bgcolor="#FFFFFF" style="padding:12px;color:#333333;font-size:14px">Weekly digest item &amp; summary for readers</td></tr>'
    const bigNewsletter = `<table>${row.repeat(2400)}</table>`
    expect(bigNewsletter.length).toBeGreaterThan(280_000)

    const started = performance.now()
    const { documentHtml } = buildEmailDocument(bigNewsletter, {
      allowRemoteImages: false,
      nonce,
      theme: darkTheme
    })
    const elapsedMs = performance.now() - started

    expect(documentHtml).toContain(DARK_MODE_BG_CLASS)
    expect(documentHtml).toContain(DARK_MODE_FG_CLASS)
    expect(elapsedMs).toBeLessThan(500)
  })
})
