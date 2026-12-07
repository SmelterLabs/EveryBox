// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  extractPlainTextFromHtml,
  plainTextToRichHtml,
  sanitizeRichHtml
} from '../src/renderer/src/utils/composerHtml'

describe('composerHtml formatting preservation', () => {
  it('extractPlainTextFromHtml preserves paragraphs, line breaks, and lists', () => {
    const html =
      '<p>Jeff,</p><p>Great. Two things:</p><ol><li>First item</li><li>Second item</li></ol><p>Thanks,<br>Alex</p>'
    const text = extractPlainTextFromHtml(html)
    expect(text).toBe('Jeff,\n\nGreat. Two things:\n\n1. First item\n2. Second item\n\nThanks,\nAlex')
  })

  it('extractPlainTextFromHtml preserves div lines and bullet lists', () => {
    const html = '<div>Line one</div><div><br></div><div>Line two</div><ul><li>Alpha</li><li>Beta</li></ul>'
    const text = extractPlainTextFromHtml(html)
    expect(text).toBe('Line one\n\nLine two\n- Alpha\n- Beta')
  })

  it('plainTextToRichHtml keeps single line breaks alongside bullet and numbered lists', () => {
    const text = 'Hi there,\nTwo things:\n\n1. Create it\n2. Send it\n\nBest,\nAlex'
    const html = plainTextToRichHtml(text)
    expect(html).toContain('<br>')
    expect(html).toContain('<ol>')
    expect(html).toContain('<li>Create it</li>')
    expect(html).toContain('<li>Send it</li>')
  })

  it('sanitizeRichHtml preserves draft HTML structure while stripping scripts and styles', () => {
    const raw =
      '<style>.x{color:red}</style><script>alert(1)</script><div>Hello</div><h3>Summary</h3><ul><li>Item A</li></ul><blockquote>Quoted</blockquote>'
    const clean = sanitizeRichHtml(raw)
    expect(clean).not.toContain('alert(1)')
    expect(clean).not.toContain('color:red')
    expect(clean).toContain('<div>Hello</div>')
    expect(clean).toContain('<p><strong>Summary</strong></p>')
    expect(clean).toContain('<ul><li>Item A</li></ul>')
    expect(clean).toContain('<blockquote>Quoted</blockquote>')
  })
})
