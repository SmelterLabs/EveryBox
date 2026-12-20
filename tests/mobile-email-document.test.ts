// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { buildEmailDocument, linkToOpen } from '../apps/mobile/src/components/emailDocument'
import { EVERYBOX_THEMES } from '../packages/shared/src/themes'

const theme = Object.values(EVERYBOX_THEMES)[0]
const nonce = 'test-nonce-1'

function render(html: string, allowRemoteImages = false) {
  const built = buildEmailDocument(html, { allowRemoteImages, nonce, theme })
  const doc = new DOMParser().parseFromString(built.documentHtml, 'text/html')
  return { ...built, doc, root: doc.getElementById('eb-root') as HTMLElement }
}

function policy(doc: Document): string {
  return doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? ''
}

describe('mobile email document: elements that could navigate or load', () => {
  it.each([
    ['an unclosed form', '<p>hi</p><form method="post" action="https://example.invalid/login"><p>Session expired</p>'],
    ['a form with controls', '<form action="https://example.invalid/x"><input name="password"><button>Sign in</button></form>'],
    ['a meta refresh', '<meta http-equiv="refresh" content="0;url=https://example.invalid/?id=1">'],
    ['an unquoted meta refresh', '<meta http-equiv=refresh content=0;url=https://example.invalid/>'],
    ['a base element', '<base href="https://example.invalid/"><a href="page">x</a>'],
    ['a prefetch link', '<link rel="dns-prefetch" href="//tracker.example.invalid">'],
    ['an unclosed iframe', '<iframe src="https://example.invalid/frame">'],
    ['an object and embed', '<object data="https://example.invalid/a"></object><embed src="https://example.invalid/b">'],
    ['an uppercase unclosed form', '<FORM ACTION=https://example.invalid/x><INPUT NAME=a>']
  ])('removes %s', (_label, html) => {
    const { root } = render(html)
    expect(root.querySelector('form, input, button, meta, base, link, iframe, object, embed')).toBeNull()
  })

  it('keeps no target, event handler or script from the email', () => {
    const { root, doc } = render(
      '<a href="https://example.com/" target="_blank" onclick="go()">x</a>' +
        '<img src="data:image/png;base64,AAAA" onerror="go()"><div onmouseover=go()>y</div>' +
        '<script>go()</script><svg><script>go()</script></svg><p>after</p>'
    )
    for (const el of Array.from(root.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name === 'target' || attr.name.startsWith('on')).toBe(false)
      }
    }
    expect(root.querySelector('script, svg')).toBeNull()
    expect(root.textContent).not.toContain('go()')
    expect(root.textContent).toContain('after')
    expect(Array.from(doc.scripts).every((s) => s.getAttribute('nonce') === nonce)).toBe(true)
  })

  it('keeps formatting markup and text', () => {
    const { root } = render('<p style="color:red">Hello <b>there</b> &amp; 1 &lt; 2</p><table><tr><td>cell</td></tr></table>')
    expect(root.querySelector('p')?.getAttribute('style')).toBe('color:red')
    expect(root.querySelector('b')?.textContent).toBe('there')
    expect(root.querySelector('td')?.textContent).toBe('cell')
    expect(root.textContent).toContain('Hello there & 1 < 2')
  })

  it('finishes quickly on many unclosed tags', () => {
    const started = Date.now()
    render('<style'.repeat(30000) + '<script'.repeat(30000) + '<form'.repeat(30000))
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('mobile email document: link and image addresses', () => {
  it.each([
    ['https', 'https://example.com/a?b=1'],
    ['mailto', 'mailto:someone@example.com']
  ])('keeps a %s link', (_label, href) => {
    expect(render(`<a href="${href}">x</a>`).root.querySelector('a')?.getAttribute('href')).toBe(href)
  })

  it.each([
    ['javascript', 'javascript:go()'],
    ['entity-encoded javascript', 'java&#115;cript:go()'],
    ['javascript split by a tab', 'java&#9;script:go()'],
    ['data', 'data:text/html,hi'],
    ['plain http', 'http://example.com/'],
    ['app deep link', 'everybox://compose?to=someone@example.com'],
    ['relative', 'page.html']
  ])('drops a %s link', (_label, href) => {
    expect(render(`<a href="${href}">x</a>`).root.querySelector('a')?.hasAttribute('href')).toBe(false)
  })

  it('holds back remote images until allowed and says so', () => {
    const html = '<img src="https://example.com/a.png"><img src=https://example.com/b.png><img src="cid:logo">'
    const blocked = render(html)
    expect(blocked.hadBlockedImages).toBe(true)
    expect(blocked.root.querySelectorAll('img')).toHaveLength(1)
    expect(policy(blocked.doc)).not.toContain('https:')

    const allowed = render(html, true)
    expect(allowed.root.querySelectorAll('img')).toHaveLength(3)
    expect(policy(allowed.doc)).toMatch(/img-src data: cid: https:/)
  })

  it('never loads a plain http image', () => {
    expect(render('<img src="http://example.com/a.png">', true).root.querySelector('img')).toBeNull()
  })

  it('upgrades protocol-relative image URLs to https and watches image loads for WebView resizing', () => {
    const allowed = render('<img src="//cdn.example.com/banner.png">', true)
    const img = allowed.root.querySelector('img')
    expect(img?.getAttribute('src')).toBe('https://cdn.example.com/banner.png')
    expect(allowed.documentHtml).toContain('watchImages')
    expect(allowed.documentHtml).toContain('ResizeObserver')

    const blocked = render('<img src="//cdn.example.com/banner.png">', false)
    expect(blocked.hadBlockedImages).toBe(true)
    expect(blocked.root.querySelector('img')).toBeNull()
  })

  it('blocks data:image/svg+xml images while keeping safe raster data URIs', () => {
    const html =
      '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">' +
      '<img src="data:image/svg+xml,<svg/>">' +
      '<img src="data&#58;image/svg+xml;base64,PHN2Zz4=">' +
      '<img src="data:image/png;base64,AAAA">'
    const { root } = render(html, true)
    const imgs = Array.from(root.querySelectorAll('img'))
    expect(imgs).toHaveLength(1)
    expect(imgs[0].getAttribute('src')).toBe('data:image/png;base64,AAAA')
  })

  it('strips dangerous CSS positioning and svg data URLs in style blocks and inline styles', () => {
    const html =
      '<style>' +
      '.a { position: fixed; top: 0; }' +
      '.b { position/*x*/:/*y*/absolute; }' +
      '.c { p\\6fsition: f\\69xed; background: url(data:image/svg+xml;base64,PHN2Zz4=); }' +
      '@import url("https://evil.example/a.css");' +
      '</style>' +
      '<div style="position: fixed; color: blue;">Overlay</div>' +
      '<span style="position: absolute; background: url(data:image/svg+xml,<svg/>)">Span</span>'
    const { root } = render(html, true)
    const styleText = root.querySelector('style')?.textContent ?? ''
    expect(styleText).not.toMatch(/position\s*:\s*(?:fixed|absolute)/i)
    expect(styleText).not.toMatch(/@import/i)
    expect(styleText).not.toMatch(/data:image\/svg\+xml/i)

    const divStyle = root.querySelector('div')?.getAttribute('style') ?? ''
    expect(divStyle).not.toMatch(/position\s*:\s*fixed/i)
    expect(divStyle).toContain('color: blue')

    const spanStyle = root.querySelector('span')?.getAttribute('style') ?? ''
    expect(spanStyle).not.toMatch(/position\s*:\s*absolute/i)
    expect(spanStyle).not.toMatch(/data:image\/svg\+xml/i)
  })
})

describe('mobile email document: content policy', () => {
  it('allows only the app script and blocks forms, base and frames', () => {
    const csp = policy(render('<p>x</p>').doc)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain(`script-src 'nonce-${nonce}'`)
    expect(csp).toContain("style-src 'unsafe-inline'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).toMatch(/img-src data: cid:;/)
  })
})

describe('linkToOpen', () => {
  it.each(['https://example.com/', 'https://example.com:8443/a/b?c=d#e', 'mailto:someone@example.com?subject=Hi'])(
    'opens %s',
    (href) => {
      expect(linkToOpen(href)).toBe(href)
    }
  )

  it.each([
    'http://example.com/',
    'javascript:go()',
    'data:text/html,hi',
    'everybox://compose?to=someone@example.com',
    'intent://example.com/#Intent;scheme=https;end',
    'file:///sdcard/a.html',
    'https://user@example.invalid/',
    ' https://example.com/',
    'https://example.com/ a',
    'HTTPS://example.com/',
    'https://example.com',
    ''
  ])('refuses %j', (href) => {
    expect(linkToOpen(href)).toBeNull()
  })
})
