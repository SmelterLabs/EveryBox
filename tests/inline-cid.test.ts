import { describe, expect, it } from 'vitest'
import {
  extractReferencedCidIds,
  isSafeInlineImageMime,
  replaceCidImagesInHtml
} from '../src/main/mail/inline-cid'

describe('inline cid: image resolution helpers', () => {
  it('allows only safe raster image MIME types and rejects SVG/HTML', () => {
    expect(isSafeInlineImageMime('image/png')).toBe(true)
    expect(isSafeInlineImageMime('image/jpeg')).toBe(true)
    expect(isSafeInlineImageMime('image/gif')).toBe(true)
    expect(isSafeInlineImageMime('image/webp')).toBe(true)
    expect(isSafeInlineImageMime('image/png; name="a.png"')).toBe(true)
    expect(isSafeInlineImageMime('image/svg+xml')).toBe(false)
    expect(isSafeInlineImageMime('text/html')).toBe(false)
    expect(isSafeInlineImageMime('application/pdf')).toBe(false)
  })

  it('extracts and replaces multiple cid: references case-insensitively', () => {
    const html =
      '<p>Hello</p><img src="cid:IMG-1@example.com"><img src=\'CID:img-2\'><img src="https://example.com/a.png">'
    const ids = extractReferencedCidIds(html)
    expect(Array.from(ids)).toEqual(['img-1@example.com', 'img-2'])

    const map = new Map<string, string>([
      ['img-1@example.com', 'data:image/png;base64,AAAA'],
      ['img-2', 'data:image/jpeg;base64,BBBB']
    ])
    const res = replaceCidImagesInHtml(html, map)
    expect(res.replacedCount).toBe(2)
    expect(res.html).toContain('src="data:image/png;base64,AAAA"')
    expect(res.html).toContain("src='data:image/jpeg;base64,BBBB'")
    expect(res.html).toContain('src="https://example.com/a.png"')
  })

  it('leaves unresolved cid: references untouched', () => {
    const html = '<img src="cid:missing-1">'
    const res = replaceCidImagesInHtml(html, new Map([['other', 'data:image/png;base64,AA']]))
    expect(res.replacedCount).toBe(0)
    expect(res.html).toBe(html)
  })
})
