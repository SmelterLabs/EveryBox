import { decodeHtmlEntities } from './html-entities'

// Text derived from HTML (sync fallback text, invite descriptions) never needs more than this
const MAX_HTML_TEXT_INPUT = 200_000

// Elements whose content is never text. A closing tag is looked for at most once per element
// kind: when it is missing, later openings of that kind are plain tags, so nothing is rescanned.
const SKIPPED_CONTENT: Record<string, RegExp> = {
  style: /<\/style>/gi,
  script: /<\/script>/gi,
  head: /<\/head>/gi
}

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
    const endTag = SKIPPED_CONTENT[name]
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

// Plain text of an HTML body: tags become spaces, entities are decoded, whitespace collapses
export function htmlToText(html: string): string {
  let out = ''
  walkHtml(html.slice(0, MAX_HTML_TEXT_INPUT), {
    text: (text) => {
      out += text
    },
    tag: () => {
      out += ' '
    }
  })
  return decodeHtmlEntities(out).replace(/\s+/g, ' ').trim()
}
