// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'

function parse(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = sanitizeEmailHtml(html)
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
  const styleOf = (html: string): string => sanitizeEmailHtml(html)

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
