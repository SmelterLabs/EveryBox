// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { buildEmailDocument, linkToOpen } from '../apps/mobile/src/components/emailDocument'
import { findBareHttpsLinks } from '../apps/mobile/src/components/bareLinks'
import { splitTextLinks } from '../apps/mobile/src/components/plainTextLinks'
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

describe('mobile email document: bare web addresses', () => {
  const linksOf = (html: string): Array<[string | null, string | null]> =>
    Array.from(render(html).root.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])

  it.each([
    ['https', '<p>https://example.com/d/abc123</p>', 'https://example.com/d/abc123', 'https://example.com/d/abc123'],
    ['www', 'Go to www.example.com/a now', 'www.example.com/a', 'https://www.example.com/a'],
    ['&amp; in the query', 'https://example.com/?a=1&amp;b=2', 'https://example.com/?a=1&b=2', 'https://example.com/?a=1&b=2'],
    ['a bare & in the query', 'https://example.com/?a=1&b=2', 'https://example.com/?a=1&b=2', 'https://example.com/?a=1&b=2'],
    ['references before and after', '&eacute;&amp;&#128512; https://example.com/x&nbsp;&lt;y', 'https://example.com/x', 'https://example.com/x'],
    ['encoded angle brackets', '&lt;https://example.com/x&gt;', 'https://example.com/x', 'https://example.com/x'],
    ['an encoded scheme', 'https&#58;//example.com/x', 'https://example.com/x', 'https://example.com/x'],
    ['trailing punctuation', 'See https://example.com/x.', 'https://example.com/x', 'https://example.com/x'],
    ['an unbalanced bracket', '(see https://example.com/x_(y)).', 'https://example.com/x_(y)', 'https://example.com/x_(y)']
  ])('links %s', (_label, html, text, href) => {
    expect(linksOf(html)).toEqual([[text, href]])
  })

  it('changes nothing in the text shown', () => {
    const html = 'A &amp; B (https://example.com/?a=1&amp;b=2), &unknown; www.example.com! &lt;b&gt; 1 < 2'
    const plain = new DOMParser().parseFromString(html, 'text/html').body.textContent
    expect(render(html).root.textContent).toBe(plain)
    expect(linksOf(html)).toHaveLength(2)
  })

  it.each([
    ['userinfo', 'https://bank.example.com@example.invalid/x'],
    ['userinfo after www', 'www.example.com@example.invalid'],
    ['encoded userinfo', 'https://example.com&#64;example.invalid/'],
    ['a backslash before the host ends', 'https://example.com\\@example.invalid/'],
    ['http', 'http://example.com/ and http://www.example.com/'],
    ['a style element', '<style>.a{content:"https://example.com/"}</style>'],
    ['a dropped element', '<title>https://example.com/</title><svg><text>www.example.com</text></svg>'],
    ['a comment', '<!-- https://example.com/ -->'],
    ['an attribute', '<p title="https://example.com/">x</p>']
  ])('makes no link from %s', (_label, html) => {
    expect(linksOf(html)).toEqual([])
  })

  it('leaves text inside a link alone and goes on after it', () => {
    expect(
      linksOf('<a href="https://example.com/a"><b>https://example.com/b</b> www.example.com</a> https://example.com/c')
    ).toEqual([
      ['https://example.com/b www.example.com', 'https://example.com/a'],
      ['https://example.com/c', 'https://example.com/c']
    ])
    expect(linksOf('<a href="http://example.com/">https://example.com/</a>')).toEqual([['https://example.com/', null]])
  })

  it.each([
    'https://example.com/?q=caf&eacute;&amp;page=2',
    'https://example.com/?q=caf&eacute&page=2',
    'https://example.com/?a=1&copy=2&lang=en&notit;x&unknown;y',
    'https://example.com/&NotEqualTilde;&fjlig;&#x80;&#0;&#xD800;&#99999999;/x',
    'https://example.com/a&sol;b&quest;c&equals;d&period;',
    'https://example.com/a&hairsp;b',
    '&NotEqualTilde;&Eacute https&colon;&sol;&sol;example&period;com/x&rpar;&comma; &eacute;',
    'https://example.com/x&ltwww.example.com/y&gt',
    'https://example.com/?a&amp'
  ])('opens the address that is shown: %s', (html) => {
    const { root } = render(html)
    expect(root.textContent).toBe(new DOMParser().parseFromString(html, 'text/html').body.textContent)
    const links = Array.from(root.querySelectorAll('a'))
    expect(links.length).toBeGreaterThan(0)
    for (const a of links) {
      const shown = a.textContent as string
      expect(a.href).toBe(new URL(shown.startsWith('www.') ? `https://${shown}` : shown).href)
    }
  })

  it('leaves the label of a dropped link alone and goes on after it', () => {
    const html =
      '<a href="https://example.com/a" src="https://example.com/image.png">https://example.com/b</a> https://example.com/c'
    expect(render(html).root.textContent).toBe('https://example.com/b https://example.com/c')
    expect(linksOf(html)).toEqual([['https://example.com/c', 'https://example.com/c']])
  })

  it('keeps the look of its own links out of reach of the email', () => {
    const { doc, root, documentHtml } = render(
      '<style>a { color: inherit; text-decoration: none }</style>https://example.com/ <a data-eb-link href="https://example.com/a">x</a>'
    )
    const head = Array.from(doc.head.querySelectorAll('style')).map((s) => s.textContent).join('\n')
    const rule = /@layer \{\s*a\[data-eb-link\] \{([^}]*)\}/.exec(head)?.[1] ?? ''
    expect(rule).toMatch(/[^-]color: #\w+ !important/)
    expect(rule).toContain('pointer-events: auto !important')
    expect(rule).toMatch(/text-decoration: underline [^;]*!important/)
    expect(documentHtml.match(/@layer/g)?.length).toBe(2)
    expect(documentHtml.indexOf('@layer {')).toBeLessThan(documentHtml.indexOf('@layer quote'))
    // Only the app can mark a link
    expect(root.querySelectorAll('a')).toHaveLength(2)
    expect(root.querySelectorAll('a[data-eb-link]')).toHaveLength(1)
  })

  it('writes nothing but a link, whatever the address holds', () => {
    const { root } = render('https://example.com/&quot;onclick=&quot;x https://example.com/&lt;img/src=x&gt; https://example.com/a&#39;b')
    expect(Array.from(root.querySelectorAll('*')).map((el) => el.tagName)).toEqual(['A', 'A', 'A'])
    for (const a of Array.from(root.querySelectorAll('a'))) expect(a.getAttributeNames()).toEqual(['data-eb-link', 'href'])
  })

  it('styles links in dark, light and light background views', () => {
    for (const t of Object.values(EVERYBOX_THEMES)) {
      for (const forceLightCanvas of [false, true]) {
        const { documentHtml } = buildEmailDocument('www.example.com', { allowRemoteImages: false, nonce, theme: t, forceLightCanvas })
        const color = forceLightCanvas ? '#1D4ED8' : t.accentText
        expect(documentHtml).toContain(`a { color: ${color}; text-decoration: underline; }`)
      }
    }
  })
})

describe('plain-text bodies: web addresses', () => {
  const linksOf = (body: string): Array<[string, string | undefined]> =>
    splitTextLinks(body).filter((p) => p.href).map((p) => [p.text, p.href])

  it('cuts a body into text and links without losing any of it', () => {
    const body = 'Hi,\n(https://example.com/a?b=1&c=2), www.example.com.\nHTTPS://Example.com:8443 bye'
    expect(splitTextLinks(body).map((p) => p.text).join('')).toBe(body)
    expect(linksOf(body)).toEqual([
      ['https://example.com/a?b=1&c=2', 'https://example.com/a?b=1&c=2'],
      ['www.example.com', 'https://www.example.com/'],
      ['HTTPS://Example.com:8443', 'https://example.com:8443/']
    ])
    expect(splitTextLinks('')).toEqual([])
    expect(splitTextLinks('no links')).toEqual([{ text: 'no links' }])
  })

  it.each([
    'http://example.com/', 'http://www.example.com/', 'https://example.com@example.invalid/', 'www.example.com@example.invalid',
    'https://example.com\\@example.invalid/', 'https://', 'https://intranet/x', 'https://example.com:99999/', 'https://1.2.3.999/',
    'me@www.example.com', 'https://a_b.example.com/', 'https://example.com%2eexample.invalid/'
  ])('leaves %j as text', (body) => {
    expect(linksOf(body)).toEqual([])
  })

  it.each([
    'https://example.com', 'https://example.com?q=1', 'https://example.com#top', 'https://example.com:443/x', 'https://127.0.0.1/x',
    'https://b\u00fccher.example/\u00fc?q=\u00e9', 'https://\u4f8b\u3048.example/', 'https://example.com/\ud83d\ude00', 'https://localhost:3000/x'
  ])('opens %j at the address a browser reads', (body) => {
    const [[, href]] = linksOf(body)
    expect(href).toBe(new URL(body).href)
    expect(linkToOpen(href as string)).toBe(href)
  })

  // Written out, because URL parsers, Node's included, change how they read some of these names between releases
  it.each([
    ['https://\u039f\u03a31.example.com/', 'https://xn--1-rmbm.example.com/'],
    ['https://\u039f\u03a3.example.com/', 'https://xn--0xai.example.com/'],
    ['https://\u03bf\u03c2.example/', 'https://xn--0xag.example/'],
    ['https://stra\u00dfe.example/', 'https://xn--strae-oqa.example/'],
    ['https://STRA\u1e9eE.example/', 'https://xn--strae-oqa.example/'],
    ['https://\u0130stanbul.example/', 'https://xn--istanbul-o0e.example/'],
    ['https://B\u00dcCHER.example/', 'https://xn--bcher-kva.example/'],
    ['https://bu\u0308cher.example/', 'https://xn--bcher-kva.example/'],
    ['https://\uff45xample.com/', 'https://example.com/'],
    ['https://example\u3002com/', 'https://example.com/'],
    ['https://exam\u00adple.com/', 'https://example.com/'],
    ['https://XN--BCHER-KVA.example/', 'https://xn--bcher-kva.example/'],
    ['https://\u05d0\u05d1.example/', 'https://xn--4dbc.example/'],
    ['https://\u0915\u094d\u200d\u0937.example/', 'https://xn--11b2ezcw70k.example/'],
    ['https://\u2460.example/', 'https://1.example/'],
    ['https://\ud83d\ude00.example/', 'https://xn--e28h.example/']
  ])('opens the international name %j at %j, from both kinds of body', (body, expected) => {
    expect(linksOf(body)[0]?.[1]).toBe(expected)
    expect(render(body).root.querySelector('a')?.getAttribute('href')).toBe(expected)
  })

  it.each([
    'https://\u05d0a.example/', 'https://a\u200db.example/', 'https://xn--a.example/', 'https://\u0301a.example/', 'https://a\uff0fb.example/',
    'https://1.2.3.09/', 'https://1.2.3.0x4g.0x4/'
  ])('makes no link from %j, which names no host', (body) => {
    expect(linksOf(body)).toEqual([])
    expect(render(body).root.querySelector('a')).toBeNull()
  })

  it('takes half a character pair without failing', () => {
    expect(linksOf('https://example.com/\ud800')[0][1]).toBe('https://example.com/%EF%BF%BD')
  })

  it('stops looking once it has the links asked for', () => {
    const matchAll = vi.spyOn(String.prototype, 'matchAll')
    let read = 0
    matchAll.mockImplementation(function* () {
      for (;;) {
        read++
        yield Object.assign(['www.example.com'], { index: 0 }) as unknown as RegExpExecArray
      }
    } as unknown as typeof String.prototype.matchAll)
    try {
      expect(findBareHttpsLinks('', 3)).toHaveLength(3)
      expect(read).toBe(3)
      expect(findBareHttpsLinks('', 0)).toEqual([])
      expect(read).toBe(3)
    } finally {
      matchAll.mockRestore()
    }
  })

  it('holds the number of links to a limit and keeps the rest as text', () => {
    const body = 'www.example.com '.repeat(2000)
    expect(linksOf(body)).toHaveLength(500)
    expect(splitTextLinks(body).map((p) => p.text).join('')).toBe(body)
  })
})

describe('bare web addresses in hostile mail', () => {
  it.each([
    ['one endless address', `https://example.com/${'a'.repeat(1_000_000)}`],
    ['an endless host', `https://${'a.'.repeat(500_000)}`],
    ['an endless international host', `https://${'\u00fc'.repeat(500_000)}.example`],
    ['many international hosts', `https://${'\u00fc\u200c'.repeat(100)}.example `.repeat(1000)],
    ['many right-to-left hosts', `https://${'\u05d0'.repeat(200)}.example `.repeat(1000)],
    ['endless brackets', `https://example.com/${')'.repeat(1_000_000)}`],
    ['endless mixed punctuation', `https://example.com/${').'.repeat(500_000)}x`],
    ['repeated schemes', 'https://'.repeat(120_000)],
    ['repeated www', 'www.'.repeat(250_000)],
    ['many addresses', 'www.example.com '.repeat(20_000)],
    ['many references', '&amp;'.repeat(200_000) + 'https://example.com/' + '&amp;'.repeat(200_000)],
    ['open references', '&'.repeat(500_000) + 'a'.repeat(500_000)]
  ])('reads %s in linear time', (_label, text) => {
    const started = Date.now()
    buildEmailDocument(text, { allowRemoteImages: false, nonce, theme })
    splitTextLinks(text)
    expect(Date.now() - started).toBeLessThan(1500)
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
