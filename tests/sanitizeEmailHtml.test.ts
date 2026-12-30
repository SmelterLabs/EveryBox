// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectDesignedMarketingEmailHtml } from '../src/renderer/src/utils/emailDarkMode'
import { limitStyles } from '../src/renderer/src/utils/parseHtml'
import { sanitizeEmailHtml, sanitizeQuotedHtml } from '../src/renderer/src/utils/sanitizeHtml'

function parse(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = sanitizeEmailHtml(html).html
  return root
}

describe('sanitizeEmailHtml: URLs', () => {
  // The app page is a file: document, so each of these would resolve to a network share
  // or a local file if it survived.
  it.each([
    ['backslash after the first slash', '/\\fileserver\\share\\a.png'],
    ['tab between two slashes', '/\t/fileserver/share/a.png'],
    ['scheme-relative', '//fileserver/share/a.png'],
    ['absolute local path', '/C:/Windows/win.ini'],
    ['relative path', 'images/a.png'],
    ['file scheme', 'file://fileserver/share/a.png'],
    ['javascript scheme', 'javascript:alert(1)']
  ])('drops an image source that is %s', (_label, src) => {
    expect(parse(`<img src="${src}">`).querySelector('img')?.hasAttribute('src')).toBe(false)
  })

  it.each([
    ['link href', '<a href="/\\fileserver\\share\\page.html">x</a>', 'a', 'href'],
    ['table background', '<table><tr><td background="/\\fileserver\\s\\a.png">x</td></tr></table>', 'td', 'background'],
    ['quote cite', '<blockquote cite="/\\fileserver\\s\\a">x</blockquote>', 'blockquote', 'cite']
  ])('drops a relative %s', (_label, html, selector, attr) => {
    expect(parse(html).querySelector(selector)?.hasAttribute(attr)).toBe(false)
  })

  it('drops relative entries from srcset and keeps web ones', () => {
    const img = parse('<img srcset="/\\fileserver\\s\\a.png 1x, https://example.com/b.png 2x">').querySelector('img')
    expect(img?.getAttribute('srcset')).toBe('https://example.com/b.png 2x')
  })

  it('keeps ordinary web, mail, phone, inline-image and embedded-part addresses', () => {
    const root = parse(
      '<a href="https://example.com/a?b=1">w</a><a href="mailto:a@example.com">m</a><a href="tel:+15550100">t</a>' +
        '<img src="https://example.com/a.png"><img src="cid:part1@example.com">' +
        '<img src="data:image/png;base64,iVBORw0KGgo=">'
    )
    expect(Array.from(root.querySelectorAll('a'), (a) => a.getAttribute('href'))).toEqual([
      'https://example.com/a?b=1',
      'mailto:a@example.com',
      'tel:+15550100'
    ])
    expect(Array.from(root.querySelectorAll('img')).every((img) => img.hasAttribute('src'))).toBe(true)
  })

  it('keeps layout attributes that are not addresses', () => {
    const td = parse('<table width="600" cellpadding="0"><tr><td align="center" bgcolor="#ffffff">x</td></tr></table>')
    expect(td.querySelector('table')?.getAttribute('width')).toBe('600')
    expect(td.querySelector('td')?.getAttribute('align')).toBe('center')
    expect(td.querySelector('td')?.getAttribute('bgcolor')).toBe('#ffffff')
  })
})

describe('sanitizeEmailHtml: image maps', () => {
  it('removes map and area elements and the usemap attribute', () => {
    const root = parse(
      '<img usemap="#m" src="https://example.com/a.png"><map name="m"><area href="https://example.com/x" shape="rect" coords="0,0,9,9"></map>'
    )
    expect(root.querySelector('map, area')).toBeNull()
    expect(root.querySelector('img')?.hasAttribute('usemap')).toBe(false)
    expect(root.querySelector('[href]')).toBeNull()
  })
})

describe('sanitizeEmailHtml: CSS addresses', () => {
  const styleOf = (html: string): string => sanitizeEmailHtml(html).html

  it.each([
    ['scheme-relative', 'url(//fileserver/share/a.png)'],
    ['file scheme', 'url(file://fileserver/share/a.png)'],
    ['quoted local path', "url('/C:/Windows/win.ini')"],
    ['relative path', 'url(a.png)'],
    ['javascript scheme', 'url(javascript:alert(1))']
  ])('neutralizes an inline-style url() that is %s', (_label, value) => {
    const out = styleOf(`<div style="background:${value}">x</div>`)
    expect(out).not.toMatch(/url\(\s*['"]?\s*(?:\/|file:|javascript:|a\.png)/i)
  })

  it('neutralizes url() inside a style block and removes @import', () => {
    const out = styleOf('<style>@import url(https://example.com/a.css); p{background:url(//fileserver/s/a.png)}</style><p>x</p>')
    expect(out).not.toContain('@import')
    expect(out).not.toMatch(/url\(\s*\/\//)
  })

  // The browser resolves CSS escapes before it reads a function name, so `u\72l(` is `url(`.
  it.each([
    ['escaped function name', 'background:u\\72l(//fileserver/s/a.png)'],
    ['escaped function name, short form', 'background:u\\rl(//fileserver/s/a.png)'],
    ['escaped slashes in the address', 'background:url(\\2f\\2f fileserver/s/a.png)'],
    ['image-set with a bare string', 'background:image-set("//fileserver/s/a.png" 1x)'],
    ['prefixed image-set', 'background:-webkit-image-set("//fileserver/s/a.png" 1x)'],
    ['escaped image-set', 'background:image-\\73 et("//fileserver/s/a.png" 1x)'],
    ['cross-fade with a bare string', 'background:cross-fade("//fileserver/s/a.png", "//fileserver/s/b.png")']
  ])('neutralizes %s', (_label, declaration) => {
    for (const html of [`<div style='${declaration}'>x</div>`, `<style>p{${declaration}}</style><p>x</p>`]) {
      const out = sanitizeEmailHtml(html).html
      expect(out).not.toContain('\\')
      expect(out).not.toMatch(/url\(\s*['"]?\s*\/|image-set\s*\(|cross-fade\s*\(/i)
    }
  })

  it('removes an @import written with escapes or with a bare string', () => {
    const out = sanitizeEmailHtml('<style>@\\69mport "//fileserver/s/a.css"; @import "//fileserver/s/b.css"; p{color:red}</style><p>x</p>').html
    expect(out).not.toContain('fileserver')
    expect(out).toContain('color:red')
  })

  it('neutralizes a font source that is not a web address', () => {
    const out = sanitizeEmailHtml('<style>@font-face{font-family:x;src:u\\rl(//fileserver/s/f.woff)}</style><p>x</p>').html
    expect(out).toContain('url(blocked://fileserver')
  })

  it('cannot be used to close the style element early', () => {
    const root = parse('<style>p{content:"\\3c /style\\3e \\3c img src=https://example.com/x.png\\3e "}</style><p>x</p>')
    expect(root.querySelector('img')).toBeNull()
  })

  it('keeps a web url() written with spaces around its quotes', () => {
    const { html } = sanitizeEmailHtml('<div style=\'background:url( "https://example.com/a.png" )\'>x</div>')
    expect(html).toContain('https://example.com/a.png')
    expect(html).not.toContain('blocked:')
  })

  it('keeps web and inline-image url() values', () => {
    const out = styleOf(
      '<style>p{background:url(https://example.com/a.png)} b{background:url("data:image/png;base64,iVBORw0KGgo=")}</style><p>x</p>'
    )
    expect(out).toContain('url(https://example.com/a.png)')
    expect(out).toContain('url("data:image/png;base64,iVBORw0KGgo=")')
  })
})

describe('sanitizeEmailHtml: active content', () => {
  it('removes scripts, event handlers, forms and frames', () => {
    const root = parse(
      '<script>window.x=1</script><img src="https://example.com/a.png" onerror="window.x=1">' +
        '<form action="https://example.com"><input name="p"></form><iframe src="https://example.com"></iframe>'
    )
    expect(root.querySelector('script, form, input, iframe')).toBeNull()
    expect(root.querySelector('img')?.hasAttribute('onerror')).toBe(false)
  })
})

describe('sanitizeEmailHtml: remote content', () => {
  const blocked = (html: string) => sanitizeEmailHtml(html, { blockRemote: true })

  it.each([
    ['image source', '<img src="https://example.com/a.png">'],
    ['plain http image source', '<img src="http://example.com/a.png">'],
    ['image source set', '<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x">'],
    ['table background', '<table><tr><td background="https://example.com/a.png">x</td></tr></table>'],
    ['style attribute url()', '<div style="background:url(https://example.com/a.png)">x</div>'],
    ['quoted style attribute url()', `<div style='background-image:url("http://example.com/a.png")'>x</div>`],
    ['escaped url() in a style block', '<style>p{background:u\\72l(https://example.com/a.png)}</style><p>x</p>'],
    ['font source in a style block', '<style>@font-face{font-family:x;src:url(https://example.com/f.woff)}</style><p>x</p>']
  ])('removes a remote %s and reports it', (_label, html) => {
    const { html: out, remoteBlocked } = blocked(html)
    expect(out).not.toMatch(/https?:/i)
    expect(remoteBlocked).toBe(true)
  })

  it('keeps inline and attached images and links when blocking', () => {
    const { html: out, remoteBlocked } = blocked(
      '<img src="cid:logo@example.com"><img src="data:image/png;base64,iVBORw0KGgo=">' +
        '<div style="background:url(data:image/png;base64,iVBORw0KGgo=)">x</div><a href="https://example.com/page">link</a>'
    )
    expect(out).toContain('src="cid:logo@example.com"')
    expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(out).toContain('url(data:image/png;base64,iVBORw0KGgo=)')
    expect(out).toContain('href="https://example.com/page"')
    expect(remoteBlocked).toBe(false)
  })

  it('keeps remote images when not blocking, and the setting of one call does not leak into the next', () => {
    expect(blocked('<img src="https://example.com/a.png">').remoteBlocked).toBe(true)
    const { html: out, remoteBlocked } = sanitizeEmailHtml('<img src="https://example.com/a.png">')
    expect(out).toContain('src="https://example.com/a.png"')
    expect(remoteBlocked).toBe(false)
  })
})

describe('sanitizeEmailHtml: containment', () => {
  it.each([
    ['a :host rule', '<style>:host{position:fixed!important;inset:0}</style><p>x</p>'],
    ['an escaped :host rule', '<style>:\\68ost{position:fixed!important}</style><p>x</p>'],
    ['a :host() rule', '<style>:host(.a){position:fixed!important}</style><p>x</p>'],
    ['a :host-context() rule', '<style>:host-context(body){position:fixed!important}</style><p>x</p>']
  ])('stops %s from styling the message box', (_label, html) => {
    expect(sanitizeEmailHtml(html).html).not.toMatch(/:host/i)
  })

  it.each([
    ['a style block', '<style>p{-webkit-app-region:drag}</style><p>x</p>'],
    ['a style attribute', '<p style="app-region:drag">x</p>']
  ])('removes window drag regions from %s', (_label, html) => {
    expect(sanitizeEmailHtml(html).html).not.toMatch(/app-region\s*:/i)
  })
})

describe('sanitizeEmailHtml: link destinations', () => {
  it('shows the real host on hover, replacing any title the sender set', () => {
    const { html } = sanitizeEmailHtml('<a href="https://login.example.net/x" title="https://bank.example.com">https://bank.example.com</a>')
    expect(html).toContain('title="Opens login.example.net"')
    expect(html).not.toContain('title="https://bank.example.com"')
  })

  it('leaves mail links without a hover host', () => {
    expect(sanitizeEmailHtml('<a href="mailto:a@example.com" title="x">m</a>').html).not.toContain('title=')
  })
})

describe('sanitizeEmailHtml: an escape hidden inside an escape', () => {
  // `\5c ` is an escaped backslash, so `u\5c 72l(` decodes once to `u\72l(`, which a browser
  // would decode again to `url(`.
  it.each([
    ['url()', '<div style="background:u\\5c 72l(https://example.com/a.png)">x</div>'],
    ['url() with a doubled backslash', '<div style="background:u\\\\72l(https://example.com/a.png)">x</div>'],
    ['@import', '<style>@\\5c 69mport "https://example.com/a.css";</style><p>x</p>'],
    ['image-set()', "<style>p{background:\\5c 69mage-set('https://example.com/a.png' 1x)}</style><p>x</p>"],
    ['a rule for the message box', '<style>:\\5c 68ost{position:fixed !important}</style><p>x</p>']
  ])('leaves no backslash behind in %s', (_label, html) => {
    const out = sanitizeEmailHtml(html, { blockRemote: true }).html
    expect(out).not.toContain('\\')
    expect(out).not.toMatch(/url\(\s*['"]?https|@import|image-set\(|:host/i)
  })
})

describe('sanitizeEmailHtml: CSS comments', () => {
  // A comment produces no token, so it may sit between a property name and its colon or
  // between the two parts of a selector without changing what the browser reads.
  it.each([
    ['a style attribute', '<p style="-webkit-app-region/**/:drag">x</p>'],
    ['a style block', '<style>*{-webkit-app-region/**/:drag}</style><p>x</p>'],
    ['a comment with text inside', '<style>p{app-region/* x */:drag}</style><p>x</p>'],
    ['an escaped comment', '<p style="-webkit-app-region\\2f **/:drag">x</p>'],
    ['a comment that appears once a backslash is dropped', '<p style="-webkit-app-region/\\5c **/:drag">x</p>']
  ])('removes a drag region split by a comment in %s', (_label, html) => {
    const out = sanitizeEmailHtml(html).html
    expect(out).not.toMatch(/app-region\s*:/i)
    expect(out).not.toContain('/*')
  })

  it.each([
    ['a style block', '<style>:/**/host{position:fixed!important}</style><p>x</p>'],
    ['a comment with text inside', '<style>:/* x */host(.a){position:fixed}</style><p>x</p>']
  ])('stops a :host rule split by a comment in %s', (_label, html) => {
    const out = sanitizeEmailHtml(html).html
    // The comment became a space, and `: host` selects nothing: the browser drops the rule
    expect(out).not.toMatch(/:host/i)
    expect(out).not.toContain('/*')
  })

  it('keeps a declaration value that merely begins with the word host', () => {
    const out = sanitizeEmailHtml('<p style="font-family: Host Grotesk, sans-serif">x</p>').html
    expect(out).toMatch(/Host Grotesk/)
  })

  it('treats an unterminated comment as running to the end', () => {
    const out = sanitizeEmailHtml('<p style="color:red;/* -webkit-app-region:drag">x</p>').html
    expect(out).toContain('color:red')
    expect(out).not.toMatch(/\/\*|app-region|drag/i)
    const block = sanitizeEmailHtml('<style>p{color:red}/* :host{position:fixed}</style><p>x</p>').html
    expect(block).toContain('p{color:red}')
    expect(block).not.toMatch(/\/\*|host|fixed/i)
  })

  it('keeps the declarations around a comment', () => {
    const out = sanitizeEmailHtml('<p style="color:/* note */red;font-weight:bold">x</p>').html
    expect(out).toMatch(/color:\s+red;font-weight:bold/)
  })

  it('removes comments from a large style in linear time', () => {
    const style = '/*'.repeat(100_000) + '*/'.repeat(100_000)
    const start = performance.now()
    sanitizeEmailHtml(`<p style="${style}color:red">x</p>`)
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('limitStyles fast pre-screen vs deep-nesting enforcement', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('skips DOMParser for ordinary emails with safe <style> blocks and repeated inline styles', () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString')
    const ordinaryOutlookHtml = `
      <html>
        <head>
          <style media="(min-width: 600px)">
            p.MsoNormal { margin: 0; font-family: "Calibri", sans-serif; color: rgb(31, 73, 125); }
            @media (max-width: 600px) { .wrap { width: calc(100% - (2 * (4px + 2px))); } }
          </style>
        </head>
        <body style="margin:0;background-color:#ffffff">
          <img sizes="(max-width: 600px) 100vw, 600px" src="cid:banner" />
          ${Array.from(
            { length: 100 },
            (_, i) =>
              `<p class="MsoNormal" style="font-size:11.0pt;font-family:&quot;Calibri&quot;,sans-serif;color:rgb(31,73,125)">Row ${i}</p>`
          ).join('')}
        </body>
      </html>
    `
    expect(limitStyles(ordinaryOutlookHtml)).toBe(ordinaryOutlookHtml)
    expect(parseSpy).not.toHaveBeenCalled()
  })

  it('falls back to DOMParser and neutralizes deeply nested or entity-obfuscated styles', () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString')
    const hostileCases = [
      `<style>p{color:${'color-mix(in srgb,'.repeat(20)}}</style><p>Hi</p>`,
      `<style>${'.a{'.repeat(50)}${'}'.repeat(50)}</style><p>Hi</p>`,
      `<p style="color:${'color-mix(in srgb,'.repeat(20)}">Hi</p>`,
      `<p style="color:${'color-mix&#40;in srgb,'.repeat(20)}">Hi</p>`,
      `<p style="color:${'color-mix&lpar;in srgb,'.repeat(20)}">Hi</p>`,
      `<style title="a>b">p{color:${'color-mix(in srgb,'.repeat(20)}}</style><p>Hi</p>`,
      `<p title="<style>/*">x</p><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`,
      `<!--<style>/*--><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`,
      `<textarea><style>/*</textarea><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`,
      `<img sizes="${'(not '.repeat(20)}" alt="Hi" />`,
      `<svg><style>p{color:${'color-mix&#40;in srgb,'.repeat(20)}}</style></svg><p>Hi</p>`
    ]
    for (const html of hostileCases) {
      parseSpy.mockClear()
      const limited = limitStyles(html)
      expect(parseSpy).toHaveBeenCalledTimes(1)
      expect(limited).not.toBe(html)
      expect(limited).not.toMatch(/<style|[\s"']style\s*=/i)
    }

    // Repeated fake <style> tags before </style> fall back immediately in linear time
    const start = performance.now()
    const repeatedOpen = `<p title="${'<style>'.repeat(5000)}">x</p><style>${'.a{'.repeat(100)}</style><p>Hi</p>`
    const limitedRepeated = limitStyles(repeatedOpen)
    expect(performance.now() - start).toBeLessThan(1500)
    expect(limitedRepeated).not.toBe(repeatedOpen)
  })

  it('keeps clean inline styles untouched in sanitizeQuotedHtml while still stripping unsafe properties', () => {
    const html =
      '<p id="clean" style="font-family:&quot;Calibri&quot;,sans-serif;color:#1F497D">Clean</p>' +
      '<div id="dirty" style="position:absolute;top:0;color:#222222">Moved</div>' +
      '<p id="neg-margin" style="margin-top:-200px;color:#333333">Shifted</p>' +
      '<p id="pos-margin" style="margin:0 0 8px 0;color:#333333">Normal margin</p>'
    const out = sanitizeQuotedHtml(html)
    const root = document.createElement('div')
    root.innerHTML = out

    expect(root.querySelector('#clean')?.getAttribute('style')).toBe('font-family:"Calibri",sans-serif;color:#1F497D')
    expect(root.querySelector('#pos-margin')?.getAttribute('style')).toBe('margin:0 0 8px 0;color:#333333')
    const dirtyStyle = root.querySelector('#dirty')?.getAttribute('style') || ''
    expect(dirtyStyle).not.toMatch(/position|top/i)
    expect(dirtyStyle).toContain('color')
    const negStyle = root.querySelector('#neg-margin')?.getAttribute('style') || ''
    expect(negStyle).not.toMatch(/margin/i)
    expect(negStyle).toContain('color')
  })
})

describe('sanitizeEmailHtml single-pass isDesigned detection parity', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each<[string, string, boolean, boolean?]>([
    ['plain correspondence', '<div class="WordSection1"><p class="MsoNormal" style="color:#111">Thanks!</p></div>', false],
    ['single transparent data table', '<table><tr><td>Q1</td><td>$100</td></tr></table>', false],
    [
      'newsletter with body bgcolor and table',
      '<html><body bgcolor="#f4f4f4"><table><tr><td>Digest</td></tr></table></body></html>',
      true
    ],
    [
      'newsletter with <head><style> light body background and photo',
      '<html><head><style>body { background-color: #ffffff; }</style></head><body><img src="cid:hero" width="600" height="200" /></body></html>',
      true
    ],
    [
      'body light background with only 1x1 tracking pixel',
      '<html><body bgcolor="#ffffff"><p>Short note</p><img src="cid:px" width="1" height="1" /></body></html>',
      false
    ],
    [
      'nested tables with light card surface',
      '<table width="600"><tr><td><table><tr><td bgcolor="#ffffff">Card</td></tr></table></td></tr></table>',
      true
    ],
    [
      'multi-column presentation table with light surface',
      '<table role="presentation"><tr><td bgcolor="#ffffff">Left</td><td>Right</td></tr></table>',
      true
    ],
    [
      'hero background image banner (images allowed)',
      '<table><tr><td style="background-image: url(https://cdn.example.com/hero.jpg);">Hero</td></tr></table>',
      true,
      false
    ],
    [
      'hero background image banner (remote images blocked)',
      '<table><tr><td style="background-image: url(https://cdn.example.com/hero.jpg);">Hero</td></tr></table>',
      false,
      true
    ]
  ])('matches detectDesignedMarketingEmailHtml for %s', (_label, rawHtml, expected, blockRemote = false) => {
    const result = sanitizeEmailHtml(rawHtml, { blockRemote })
    expect(result.isDesigned).toBe(expected)
    expect(result.isDesigned).toBe(detectDesignedMarketingEmailHtml(result.html, result.bodyAttrs))
  })
})
