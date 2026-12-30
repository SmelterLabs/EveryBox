// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { extractPlainTextFromHtml, plainTextToRichHtml, sanitizeRichHtml } from '../src/renderer/src/utils/composerHtml'
import { isDesignedMarketingEmail, parseCssColor } from '../src/renderer/src/utils/emailDarkMode'
import { linkifyElement, trimTrailingUrlPunctuation } from '../src/renderer/src/utils/linkify'
import { limitStyles } from '../src/renderer/src/utils/parseHtml'
import { collapseQuotedReplies } from '../src/renderer/src/utils/quoteCollapse'
import { remapDocumentSelectors, sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'

const page = (html: string): HTMLElement => {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}
const spaces = ' '.repeat(120_000)

describe('an email cannot freeze the reader', () => {
  it.each<[string, () => unknown]>([
    ['spaces after url( in a style', () => sanitizeEmailHtml(`<p style="background:url(${spaces}x)">Hi</p>`)],
    ['spaces before an allowed address in a style', () => sanitizeEmailHtml(`<p style="background:url(${spaces}cid:a)">Hi</p>`, { blockRemote: true })],
    ['many url( with spaces', () => sanitizeEmailHtml(`<style>p{background:${`url(${' '.repeat(300)}`.repeat(400)}}</style><p>Hi</p>`)],
    ['spaces in a selector', () => remapDocumentSelectors(`body a${spaces}b{color:red}`)],
    ['spaces between selectors', () => remapDocumentSelectors(`body${spaces}x,${spaces}y{color:red}`)],
    ['a very long selector', () => remapDocumentSelectors(`body ${'a>'.repeat(60_000)}b{color:red}`)],
    ['repeated roots in a selector', () => remapDocumentSelectors(`${`body${' '.repeat(300)}`.repeat(400)}x{color:red}`)],
    ['deeply nested at-rules', () => remapDocumentSelectors(`body{color:red}${'@media all{'.repeat(60_000)}`)],
    ['spaces in a colour', () => parseCssColor(`rgb(${' '.repeat(4000)}x`)],
    ['spaces inside a colour', () => parseCssColor(`hsl(1${' '.repeat(4000)}2`)],
    ['body rules that never close', () => isDesignedMarketingEmail(page(`<style>${'body{'.repeat(40_000)}</style><p>Hi</p>`))],
    ['unclosed colours in the body style', () => isDesignedMarketingEmail(page('<p>Hi</p>'), { style: `background: ${'rgb('.repeat(40_000)}` })],
    ['spaces in the body style', () => isDesignedMarketingEmail(page('<p>Hi</p>'), { style: `${`background${' '.repeat(300)}`.repeat(400)}` })],
    ['a web address with endless brackets', () => trimTrailingUrlPunctuation(`https://a.example/${')'.repeat(120_000)}`)],
    ['a web address with endless mixed punctuation', () => trimTrailingUrlPunctuation(`https://a.example/${').'.repeat(60_000)}`)],
    ['a web address with punctuation inside', () => trimTrailingUrlPunctuation(`https://a.example/${'.'.repeat(120_000)}x`)],
    ['many blockquotes', () => collapseQuotedReplies(page(`<p>Hi</p>${'<blockquote></blockquote>'.repeat(6000)}<p>End</p>`))],
    ['many blockquotes and nothing before them', () => collapseQuotedReplies(page(`${'<blockquote></blockquote>'.repeat(6000)}`))],
    ['many reply lines and nothing before them', () => collapseQuotedReplies(page(`${'<div><style>x</style></div>'.repeat(3000)}${'<p>On Monday Pat wrote:</p>'.repeat(1)}`))],
    ['reply lines hidden in styles', () => collapseQuotedReplies(page(`${'<div><style>On Monday Pat wrote:</style></div>'.repeat(4000)}`))],
    ['deeply nested blocks', () => collapseQuotedReplies(page(`${'<div>'.repeat(400)}${'x<br>'.repeat(4000)}${'</div>'.repeat(400)}`))],
    ['reply lines that never end', () => collapseQuotedReplies(page(`${`<div>On ${'wrote: '.repeat(50)}x</div>`.repeat(2000)}`))],
    ['percent signs in a draft', () => sanitizeRichHtml(`<p>${'%'.repeat(120_000)}@</p>`)],
    ['spaces in a draft made into text', () => extractPlainTextFromHtml(`<p>a${spaces}b</p>`)],
    ['many paragraphs in a draft made into text', () => extractPlainTextFromHtml('<p>a</p>'.repeat(8000))],
    ['unclosed links in a plain draft', () => plainTextToRichHtml(`${'['.repeat(120_000)}`)],
    ['links without an end in a plain draft', () => plainTextToRichHtml(`${'[a]('.repeat(10_000)}`)],
    ['unclosed emphasis in a plain draft', () => plainTextToRichHtml(`${'**a'.repeat(200_000)}`)],
    ['as much unclosed emphasis as is read', () => plainTextToRichHtml(`${'**a'.repeat(6_600)}`)]
  ])('with %s', (_name, work) => {
    const started = performance.now()
    work()
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

describe('what ordinary mail looks like stays the same', () => {
  it('reads colours', () => {
    expect(parseCssColor('rgb( 1, 2 , 3 )')).toEqual({ r: 1, g: 2, b: 3, a: 1 })
    expect(parseCssColor('rgba(1 2 3 / 50%)')).toEqual({ r: 1, g: 2, b: 3, a: 0.5 })
    expect(parseCssColor('hsl(0, 100%, 50%)')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(parseCssColor('rgb(1,2')).toBeNull()
    expect(parseCssColor('rgb()')).toBeNull()
  })

  it('trims punctuation after web addresses', () => {
    const cases: [string, string, string][] = [
      ['https://a.example/x.', 'https://a.example/x', '.'],
      ['https://a.example/x).', 'https://a.example/x', ').'],
      ['https://a.example/x_(y)', 'https://a.example/x_(y)', ''],
      ['https://a.example/x_(y))!', 'https://a.example/x_(y)', ')!'],
      ['https://a.example/[a]]}', 'https://a.example/[a]', ']}'],
      ['https://a.example/?q=a.b', 'https://a.example/?q=a.b', '']
    ]
    for (const [raw, url, trailing] of cases) expect(trimTrailingUrlPunctuation(raw)).toEqual({ url, trailing })
    const root = page('See https://a.example/x_(y), ok')
    linkifyElement(root)
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://a.example/x_(y)')
  })

  it('moves document styles onto the message', () => {
    expect(remapDocumentSelectors('html, body { color: red }')).toBe('.email-root { color: red }')
    expect(remapDocumentSelectors('body > p , a:hover{x:y}')).toBe('.email-root > p , a:hover{x:y}')
    expect(remapDocumentSelectors('@media (max-width:9px){ html body , p { x:y } }')).toBe('@media (max-width:9px){ .email-root , p { x:y } }')
    expect(remapDocumentSelectors('.body{a:b} body[data-x="body"]{c:d}')).toBe('.body{a:b} .email-root[data-x="body"]{c:d}')
  })

  it('collapses quoted replies', () => {
    for (const html of [
      '<p>Yes</p><p>On Monday Pat wrote:</p><blockquote>Old</blockquote>',
      '<p>Yes</p><div>From: Pat<br>Sent: Monday<br>To: Kim<br>Subject: Old</div><p>Old</p>',
      '<p>Yes</p><blockquote>Old</blockquote>',
      '<div>Yes</div><div class="gmail_quote">Old</div>'
    ]) {
      const root = page(html)
      expect(collapseQuotedReplies(root)).toBe(1)
      expect(root.querySelector('.eb-quote-content')?.textContent).toContain('Old')
      expect(root.querySelector('.eb-quote-content')?.textContent).not.toContain('Yes')
    }
    expect(collapseQuotedReplies(page('<blockquote>Only this</blockquote>'))).toBe(0)
    expect(collapseQuotedReplies(page('<p>Look:</p><blockquote>A saying</blockquote><p>Nice, no?</p>'))).toBe(0)
  })

  it('keeps the text of a draft', () => {
    expect(extractPlainTextFromHtml('<p>a  b </p><p>c</p><ul><li>d</li><li>e</li></ul><p><br></p><p>f</p>')).toMatchInlineSnapshot(`
      "a  b

      c

      - d
      - e

      f"
    `)
  })
})

describe('styles nested deeper than any real email has', () => {
  const css = (text: string): string => /<style>([^]*)<\/style>/.exec(sanitizeEmailHtml(`<style>${text}</style><p>Hi</p>`).html)?.[1] ?? ''
  // The browser itself takes minutes to apply these
  it.each([
    ['rules', 'body{'.repeat(1000)],
    ['closed rules', `${'.a{'.repeat(1000)}${'}'.repeat(1000)}`],
    ['conditions', '@media all{'.repeat(1000)],
    ['rules with a brace in a string', '.a{content:"}";'.repeat(1000)],
    ['rules with a brace in an address', '.a{b:url(cid:});'.repeat(1000)],
    ['rules with a brace in parentheses', '.a{b:(});'.repeat(1000)]
  ])('are dropped: %s', (_label, text) => expect(css(`p{color:red} ${text}`)).toBe(''))

  it.each([
    'p{color:red}'.repeat(5000),
    '@media (min-width:9px){.a{color:red;&:hover{color:blue}}}',
    '.a{background:url(cid:x);width:calc((1px + 2px) * 3)} .b{content:"{"}',
    `.a{content:"it's}"} `.repeat(100)
  ])('and others stay (%#)', (text) => expect(css(text).trim()).toBe(text.trim()))
})

describe('the browser never gets styles that nest too deep', () => {
  const deep = 'color-mix(in srgb,'.repeat(40)
  it.each([
    ['a style attribute', `<p style="color:${deep}">Hi</p>`],
    ['a style attribute on the body', `<body style='color:${deep}'>Hi</body>`],
    ['an upper case attribute with spaces', `<p STYLE \n= "color:${deep}">Hi</p>`],
    ['an attribute without quotes', `<p style=color:${'min('.repeat(40)}>Hi</p>`],
    ['an attribute written with entities', `<p style="color:${'color-mix&#40;in srgb,'.repeat(40)}">Hi</p>`],
    ['an attribute behind a harmless copy', `<p data-css-style="color:red" style="color:${deep}">Hi</p>`],
    ['an attribute after a comment that looks like a tag', `<!--<a x="--><p style="color:${deep}">Hi</p>`],
    ['a style element', `<style>p{color:${deep}}</style><p>Hi</p>`],
    ['a style element behind an odd attribute', `<style title="a>b">p{color:${deep}}</style><p>Hi</p>`],
    ['a style element after a fake style tag in an attribute', `<p title="<style>/*">x</p><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`],
    ['a style element after a fake style tag in a comment', `<!--<style>/*--><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`],
    ['a style element after a fake style tag in textarea', `<textarea><style>/*</textarea><style>${'.a{'.repeat(5000)}</style><p>Hi</p>`],
    ['a style element in noscript', `<noscript><style>${'a{'.repeat(9000)}</style></noscript><p>Hi</p>`],
    ['closing brackets in a string', `<p style='color:${'color-mix(in srgb,")",'.repeat(40)}'>Hi</p>`],
    ['closing brackets in a comment', `<p style="color:${'color-mix(in srgb,/*)*/'.repeat(40)}">Hi</p>`],
    ['closing brackets behind a backslash', `<p style="color:${'color-mix(in srgb,\\),'.repeat(40)}">Hi</p>`],
    ['image sizes', `<img sizes="${'(not '.repeat(9000)}" alt="Hi">`],
    ['a media attribute', `<style media="${'(not '.repeat(9000)}">p{}</style><p>Hi</p>`]
  ])('in %s', (_label, html) => {
    const limited = limitStyles(html)
    expect(limited).not.toBe(html)
    expect(limited).not.toMatch(/<style|[\s"']style\s*=/i)
    expect(limited).toContain('Hi')
  })

  it('not even when removing an escape or a comment would make one', () => {
    for (const html of [
      `<p style="color:${'color-mix\\28 in srgb,'.repeat(40)}">Hi</p>`,
      `<style>p{color:${'color-mix\\(in srgb,'.repeat(40)}}</style><p>Hi</p>`
    ]) {
      expect(sanitizeEmailHtml(html).html).not.toMatch(/(?:color-mix\([^)]*){9}/)
      expect(sanitizeRichHtml(html)).not.toMatch(/(?:color-mix\([^)]*){9}/)
    }
  })

  it('and ordinary mail is not touched', () => {
    for (const html of [
      '<html><head><style media="(min-width:9px) and (not (print))">@media (max-width:600px){.a{width:calc(100% - (2 * (3px + 4px)))!important}}</style></head><body style="margin:0"><img sizes="(max-width: 9px) 1px, 2px" srcset="cid:a 1w"><p style="background:url(cid:a)">style="x"</p></body></html>',
      `<style>${'.a{color:red;background:linear-gradient(rgba(0,0,0,.1),rgb(1 2 3))}'.repeat(3000)}</style>`,
      '<p>No styles, (((((((((((((((((((( ok</p>'
    ]) {
      expect(limitStyles(html)).toBe(html)
    }
  })
})

describe('styles in an email stay harmless', () => {
  const style = (css: string): string => sanitizeEmailHtml(`<style>${css}</style><p>Hi</p>`).html
  it('cannot rebuild a removed rule out of its pieces', () => {
    for (const css of [
      '@imp@import x;ort url(https://a.example/x.css);',
      '-webkit-app-reg@import x;ion:drag',
      ':ho@import x;st{color:red}',
      '/@import x;* a *@import x;/ b'
    ]) {
      expect(style(`p{color:red} ${css}`)).not.toMatch(/@import|app-region|:host/i)
    }
  })
  it('shows where a link goes whatever titles are inside it', () => {
    const { html } = sanitizeEmailHtml('<a href="https://bad.example/x"><b title="Opens good.example">Go</b></a><i title="ok">x</i>')
    const root = page(html)
    expect(root.querySelector('a')?.title).toBe('Opens bad.example')
    expect(root.querySelector('a b')?.hasAttribute('title')).toBe(false)
    expect(root.querySelector('i')?.title).toBe('ok')
  })
})
