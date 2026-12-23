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

describe('mobile email document: styles the WebView cannot take', () => {
  it.each([
    ['a style element', `<style>${'a{'.repeat(10_000)}</style><p>Hi</p>`],
    ['a style attribute', `<p style="color:${'color-mix(in srgb,'.repeat(60)}red">Hi</p>`],
    ['a style attribute with escapes', `<p style="width:${'\\63 alc('.repeat(60)}1px">Hi</p>`]
  ])('leaves out %s that nests without end', (_label, html) => {
    const { documentHtml, root } = render(html)
    expect(root.textContent).toContain('Hi')
    expect(documentHtml).not.toMatch(/a\{a\{|color-mix\(in srgb,color-mix|calc\(calc/)
  })

  it('keeps ordinary nesting', () => {
    const css = '@media (max-width:600px){ @supports (display:grid){ .a{ width: calc(100% - (2 * 4px)) } } }'
    expect(render(`<style>${css}</style><p>Hi</p>`).documentHtml).toContain('calc(100% - (2 * 4px))')
  })
})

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

  it.each([
    ['unclosed url(', 'url('.repeat(300_000)],
    ['unclosed protocol-relative url(//', 'url(//'.repeat(200_000)],
    ['unclosed url(https:', 'url(https:'.repeat(150_000)],
    ['a long run of spaces after url(', `url(${' '.repeat(500_000)}x)`],
    ['a long run of spaces after url(//', `url(//a${' '.repeat(500_000)}`],
    ['a quote, then spaces', `url("${' '.repeat(500_000)}`],
    ['spaces before the bracket', `url${' '.repeat(500_000)}x`],
    ['repeated position', 'position:'.repeat(150_000)],
    ['position and spaces', `position:${' '.repeat(500_000)}`],
    ['open comments', '/*'.repeat(300_000)]
  ])('reads CSS with %s in linear time', (_label, css) => {
    for (const allowRemoteImages of [false, true]) {
      const started = Date.now()
      buildEmailDocument(`<style>${css}</style><p style="background:${css.replace(/"/g, '&quot;')}">hi</p>`, {
        allowRemoteImages,
        nonce,
        theme
      })
      expect(Date.now() - started).toBeLessThan(1500)
    }
  })

  it('reads mail in full when a character changes length in lower case', () => {
    const { root } = render('<p>İstanbul İzmir</p><p style="color:red">ikinci</p>')
    expect(root.querySelectorAll('p')).toHaveLength(2)
    expect(root.textContent).toBe('İstanbul İzmirikinci')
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

  it('keeps HTML background attribute images (e.g. Zillow property cards) when allowed and strips only the attribute when blocked', () => {
    const html =
      '<table><tr><th background="https://photos.example.com/home.jpg" style="background-size: cover">For sale</th></tr></table>'
    const allowed = render(html, true)
    const thAllowed = allowed.root.querySelector('th')
    expect(thAllowed?.getAttribute('background')).toBe('https://photos.example.com/home.jpg')
    expect(thAllowed?.textContent).toContain('For sale')

    const blocked = render(html, false)
    const thBlocked = blocked.root.querySelector('th')
    expect(blocked.hadBlockedImages).toBe(true)
    expect(thBlocked?.hasAttribute('background')).toBe(false)
    expect(thBlocked?.textContent).toContain('For sale')

    // Unsafe schemes in background are dropped without removing the cell
    const unsafe = render('<table><tr><td background="javascript:alert(1)">Safe text</td></tr></table>', true)
    expect(unsafe.root.querySelector('td')?.hasAttribute('background')).toBe(false)
    expect(unsafe.root.querySelector('td')?.textContent).toContain('Safe text')
  })

  it('preserves safe srcset URLs (including commas inside CDN URLs) and blocks them when remote images are off', () => {
    const html =
      '<img src="https://cdn.example.com/base.jpg" srcset="https://cdn.example.com/w_183,c_limit/photo.jpg 183w, //cdn.example.com/w_366,c_limit/photo.jpg 366w, http://insecure.example.com/bad.jpg 720w">'
    const allowed = render(html, true)
    const srcset = allowed.root.querySelector('img')?.getAttribute('srcset')
    expect(srcset).toBe('https://cdn.example.com/w_183,c_limit/photo.jpg 183w, https://cdn.example.com/w_366,c_limit/photo.jpg 366w')

    const blocked = render('<img src="data:image/png;base64,AAAA" srcset="https://cdn.example.com/a.jpg 2x">', false)
    expect(blocked.hadBlockedImages).toBe(true)
    expect(blocked.root.querySelector('img')?.hasAttribute('srcset')).toBe(false)
  })

  it('upgrades protocol-relative CSS url(...) and reports hadBlockedImages when remote CSS backgrounds are blocked', () => {
    const html = '<div style="background-image: url(//cdn.example.com/hero.jpg)">Hero</div>'
    const allowed = render(html, true)
    expect(allowed.root.querySelector('div')?.getAttribute('style')).toContain('https://cdn.example.com/hero.jpg')

    const blocked = render(html, false)
    expect(blocked.hadBlockedImages).toBe(true)
    expect(blocked.root.querySelector('div')?.getAttribute('style')).toContain('url(blocked:')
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
    expect(styleText).not.toMatch(/url\(\s*['"]?data:image\/svg\+xml/i)

    const divStyle = root.querySelector('div')?.getAttribute('style') ?? ''
    expect(divStyle).not.toMatch(/position\s*:\s*fixed/i)
    expect(divStyle).toContain('color: blue')

    const spanStyle = root.querySelector('span')?.getAttribute('style') ?? ''
    expect(spanStyle).not.toMatch(/position\s*:\s*absolute/i)
    expect(spanStyle).not.toMatch(/url\(\s*['"]?data:image\/svg\+xml/i)
  })
})

describe('mobile email document: CSS the WebView reads is the CSS that was checked', () => {
  const styleOf = (style: string, allow = true): string =>
    render(`<p style="${style}">x</p>`, allow).root.querySelector('p')?.getAttribute('style') ?? ''

  it.each([
    ['a named reference the filter does not know', 'position&colon;fixed'],
    ['a doubly escaped reference', 'position&amp;#58;fixed'],
    ['a variable', '--p:fixed;position:var(--p)'],
    ['an environment value', 'position:env(x, fixed)'],
    ['spaces', 'position :\n fixed'],
    ['a word joined by a removed rule', 'posi@import x;tion:fixed']
  ])('keeps no overlay position written with %s', (_label, style) => {
    expect(styleOf(style)).not.toMatch(/position\s*:\s*(?:fixed|absolute|var|env)/i)
  })

  it.each([
    ['a feature query', '@supports (position: sticky){.a{color:red}}'],
    ['a feature query it cannot read', '@supports (position: -webkit-sticky){.a{color:red}}'],
    ['an attribute selector', '[style*="position:absolute"]{top:0}'],
    ['an attribute selector in single quotes', "[style*='position:fixed']{top:0}"],
    ['a query with no spaces', '@supports(position:fixed){.a{color:red}}']
  ])('keeps the rules after %s', (_label, css) => {
    const { root } = render(`<style>${css} .b{color:blue}</style><p>x</p>`)
    const kept = root.querySelector('style')?.textContent ?? ''
    expect(kept).toContain('.b{color:blue}')
    for (const [open, close] of ['{}', '()', '[]']) expect(kept.split(open).length, kept).toBe(kept.split(close).length)
    expect(kept).not.toMatch(/position\s*:\s*(?:fixed|absolute|-webkit)/i)
  })

  it('lets no overlay position through behind a bracket or a quote', () => {
    for (const css of ['.a{position:var(--p,fixed)}', '.a{position:"x" fixed}', '.a{position:(fixed)}', '.a{position:){position:fixed}}', ".a{position:'position:fixed'}"]) {
      const sheet = document.createElement('style')
      sheet.textContent = render(`<style>${css}</style><p class="a">x</p>`).root.querySelector('style')?.textContent ?? ''
      expect(sheet.textContent, css).not.toMatch(/position\s*:\s*(?:fixed|absolute|var|\(|")/i)
    }
  })

  it('keeps no address the filter did not allow, however it is escaped', () => {
    for (const style of ['background:&amp;#117;rl(http://example.invalid/a.png)', 'background:url( "http://example.invalid/a.png" )']) {
      expect(styleOf(style)).not.toMatch(/url\(\s*["']?http:/i)
    }
  })

  it('keeps ordinary positions, background positions and allowed images', () => {
    expect(styleOf('position:relative !important;top:2px')).toBe('position:relative !important;top:2px')
    expect(styleOf('background-position: var(--p) center')).toBe('background-position: var(--p) center')
    expect(styleOf("background:url( 'https://cdn.example.com/a(1).png' ) no-repeat")).toBe(
      "background:url('https://cdn.example.com/a(1).png' ) no-repeat"
    )
    expect(styleOf('background:url(cid:logo)', false)).toBe('background:url(cid:logo)')
  })

  it('contains a quote of earlier mail so nothing in it can cover the reply above', () => {
    const { doc } = render('<p>My answer</p><blockquote><div style="position:relative;top:-300px">x</div></blockquote>')
    const head = Array.from(doc.head.querySelectorAll('style')).map((s) => s.textContent).join('\n')
    const rule = /@layer quote \{\s*blockquote \{([^}]*)\}/.exec(head)?.[1] ?? ''
    for (const needed of ['display: block', 'position: relative', 'inset: auto', 'z-index: 0', 'isolation: isolate', 'overflow-x: auto', 'overflow-y: hidden', 'transform: none', 'margin: 8px 0']) {
      expect(rule).toContain(`${needed} !important`)
    }
    // The first layer wins over any !important rule in the email, so it must come before the email's own styles
    expect(doc.documentElement.outerHTML.indexOf('@layer quote')).toBeLessThan(doc.documentElement.outerHTML.indexOf('My answer'))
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
