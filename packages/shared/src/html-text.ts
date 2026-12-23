import { decodeHtmlEntities } from './html-entities'

// Text derived from HTML (sync fallback text, invite descriptions) never needs more than this
const MAX_HTML_TEXT_INPUT = 200_000

// Elements whose content is never text. A closing tag is looked for at most once per element
// kind: when it is missing, later openings of that kind are plain tags, so nothing is rescanned.
// The sender chooses the tag names looked up here, so this is a Map: a plain object would also
// answer for names every object has, such as `constructor`.
const SKIPPED_CONTENT = new Map([
  ['style', /<\/style>/gi],
  ['script', /<\/script>/gi],
  ['head', /<\/head>/gi]
])

export interface HtmlVisitor {
  text(text: string): void
  // name is lower case, with a leading '/' for a closing tag ('' for comments and doctypes)
  tag(name: string, raw: string): void
}

/**
 * Walks HTML once, left to right, with indexOf scans only, so the work is linear in the input
 * whatever the markup (unclosed tags, unterminated `<style>`, runs of `<`). A `<` with no later
 * `>` is text, and style/script/head content is dropped when the element is closed.
 */
export function walkHtml(html: string, visit: HtmlVisitor): void {
  const missingClose = new Set<string>()
  let i = 0
  while (i < html.length) {
    const open = html.indexOf('<', i)
    if (open === -1) break
    const close = html.indexOf('>', open + 1)
    if (close === -1) break
    if (open > i) visit.text(html.slice(i, open))
    const raw = html.slice(open, close + 1)
    const name = (raw.slice(0, 40).match(/^<(\/?[a-z][a-z0-9]*)/i)?.[1] ?? '').toLowerCase()
    i = close + 1
    const endTag = SKIPPED_CONTENT.get(name)
    if (endTag && !missingClose.has(name)) {
      endTag.lastIndex = i
      if (endTag.exec(html)) {
        i = endTag.lastIndex
        continue
      }
      missingClose.add(name)
    }
    visit.tag(name, raw)
  }
  if (i < html.length) visit.text(html.slice(i))
}

const PARAGRAPH_TAGS = new Set([
  'p',
  '/p',
  'h1',
  '/h1',
  'h2',
  '/h2',
  'h3',
  '/h3',
  'h4',
  '/h4',
  'h5',
  '/h5',
  'h6',
  '/h6',
  'blockquote',
  '/blockquote',
  'pre',
  '/pre',
  'ul',
  '/ul',
  'ol',
  '/ol',
  'table',
  '/table',
  'section',
  '/section',
  'article',
  '/article',
  'header',
  '/header',
  'footer',
  '/footer'
])

const LINE_TAGS = new Set([
  'div',
  '/div',
  'tr',
  '/tr',
  '/li',
  'dt',
  '/dt',
  'dd',
  '/dd',
  'address',
  '/address',
  'figure',
  '/figure',
  'figcaption',
  '/figcaption'
])

const CELL_TAGS = new Set(['td', '/td', 'th', '/th'])

/**
 * Plain text of an HTML body, preserving paragraph breaks, line breaks, and list structure
 * while decoding HTML entities and collapsing inline horizontal whitespace.
 */
export function htmlToText(html: string): string {
  if (!html) return ''
  let out = ''
  let inPre = 0
  let trailingNewlines = 0
  let hasContent = false
  let atListBullet = false

  const ensureNewlines = (count: 1 | 2): void => {
    if (!hasContent || atListBullet) return
    while (trailingNewlines < count) {
      out += '\n'
      trailingNewlines += 1
    }
  }

  walkHtml(html.slice(0, MAX_HTML_TEXT_INPUT), {
    text: (text) => {
      if (!text) return
      if (inPre > 0) {
        const normalized = text.replace(/\r\n?/g, '\n')
        out += normalized
        hasContent = true
        atListBullet = false
        let nl = 0
        for (let k = normalized.length - 1; k >= 0 && normalized[k] === '\n'; k--) nl += 1
        trailingNewlines = nl > 0 ? Math.min(2, nl) : 0
        return
      }
      const collapsed = text.replace(/[\r\n\t ]+/g, ' ')
      if (collapsed === ' ' && (!hasContent || trailingNewlines > 0 || out.endsWith(' '))) return
      out += collapsed
      if (collapsed.trim().length > 0) {
        hasContent = true
        trailingNewlines = 0
        atListBullet = false
      }
    },
    tag: (name) => {
      if (name === 'pre') {
        ensureNewlines(2)
        inPre += 1
        return
      }
      if (name === '/pre') {
        if (inPre > 0) inPre -= 1
        ensureNewlines(2)
        return
      }
      if (name === 'br') {
        if (hasContent && !atListBullet && trailingNewlines < 2) {
          out += '\n'
          trailingNewlines += 1
        }
        return
      }
      if (name === 'hr') {
        atListBullet = false
        ensureNewlines(2)
        out += '---'
        hasContent = true
        trailingNewlines = 0
        ensureNewlines(2)
        return
      }
      if (name === 'li') {
        atListBullet = false
        ensureNewlines(1)
        out += '- '
        hasContent = true
        trailingNewlines = 0
        atListBullet = true
        return
      }
      if (PARAGRAPH_TAGS.has(name)) {
        ensureNewlines(2)
        return
      }
      if (LINE_TAGS.has(name)) {
        if (name === '/li') atListBullet = false
        ensureNewlines(1)
        return
      }
      if (CELL_TAGS.has(name)) {
        if (hasContent && trailingNewlines === 0 && !out.endsWith(' ')) {
          out += ' '
        }
      }
    }
  })

  // Runs of blanks become one space first: a pattern for blanks before a line break would otherwise
  // start over at every blank of a run a sender can make as long as the input
  return decodeHtmlEntities(out)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]?\n[ \t]?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Single-line plain-text preview of an HTML body, suitable for thread-list snippets.
 */
export function htmlToSingleLineText(html: string): string {
  return htmlToText(html).replace(/\s+/g, ' ').trim()
}
