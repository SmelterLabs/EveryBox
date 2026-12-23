import { createRequire } from 'module'
import { join, resolve } from 'path'
import { simpleParser } from 'mailparser'
import { describe, expect, it } from 'vitest'

// The HTML-to-text path runs through htmlparser2, whose domutils version is set by an override in package.json.
// These exact outputs were recorded with the version mailparser ships, so a change of either shows up here.

const HEADERS = [
  'From: Ada Example <ada@example.com>',
  'To: Sam Sample <sam@example.org>',
  'Subject: Sample',
  'Message-ID: <sample@example.com>',
  'MIME-Version: 1.0'
].join('\r\n')

async function textOf(html: string): Promise<string | undefined> {
  const mail = await simpleParser(`${HEADERS}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}`)
  return mail.text
}

describe('mailparser HTML handling', () => {
  it('converts HTML-only mail to text', async () => {
    expect(await textOf('<h1>Hello</h1><p>One &amp; two</p><p>Three<br>four</p>')).toBe(
      'HELLO\n\nOne & two\n\nThree\nfour'
    )
  })

  it('keeps link targets', async () => {
    expect(
      await textOf(
        '<p><a href="https://example.com/a?b=1&amp;c=2">Site</a> <a href="mailto:x@example.com">mail</a> <a href="#x">anchor</a></p>'
      )
    ).toBe('Site [https://example.com/a?b=1&c=2] mail [x@example.com] anchor')
  })

  it('formats nested lists', async () => {
    expect(await textOf('<ul><li>a<ol start="3"><li>b</li><li>c</li></ol></li><li>d</li></ul>')).toBe(
      ' * a\n   3. b\n   4. c\n * d'
    )
  })

  it('keeps the content of nested tables in order', async () => {
    expect(
      await textOf(
        '<table><tr><td>A<table><tr><td>in1</td><td>in2</td></tr></table></td><td>B</td></tr><tr><th colspan=2>C</th></tr></table>'
      )
    ).toBe('A\n\nin1in2\n\nBC')
  })

  it('recovers from malformed HTML', async () => {
    expect(
      await textOf(
        '<p>one<p>two<b>bold<i>both</b>it</i><table><tr><td>x<div></table></span><a href="https://example.com>q</a> <<>> &bogus; <!-- open'
      )
    ).toBe('one\n\ntwoboldbothit\n\nx\n')
  })

  it('joins the text and HTML parts of a multipart message and keeps its attachment', async () => {
    const mail = await simpleParser(
      [
        HEADERS,
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain',
        '',
        'first',
        '--b1',
        'Content-Type: text/html',
        '',
        '<p>second <a href="https://example.com">l</a></p>',
        '--b1',
        'Content-Type: text/plain; name="n.txt"',
        'Content-Disposition: attachment; filename="n.txt"',
        '',
        'file',
        '--b1--',
        ''
      ].join('\r\n')
    )
    expect(mail.text).toBe('first\nsecond l [https://example.com]')
    expect(mail.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([['n.txt', 'file']])
  })

  it.each([50, 500, 50_000])('handles %i nested elements', async (depth) => {
    const html = `${'<div>'.repeat(depth)}deep${'</div>'.repeat(depth)}`
    const mail = await simpleParser(`${HEADERS}\r\nContent-Type: text/html\r\n\r\n${html}`)
    expect(mail.html).toBe(html)
    expect(typeof mail.text).toBe('string')
    if (depth <= 500) expect(mail.text).toBe('deep')
  })

  it('resolves the overridden domutils from the top-level folder, the copy the installer packages', () => {
    const nodeModules = resolve(__dirname, '../node_modules')
    const fromHtmlparser2 = createRequire(join(nodeModules, 'htmlparser2', 'package.json'))
    expect(fromHtmlparser2.resolve('domutils')).toBe(join(nodeModules, 'domutils', 'dist', 'index.js'))
  })
})
