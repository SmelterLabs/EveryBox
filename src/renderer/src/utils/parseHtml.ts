import { isNestedTooDeep } from '../../../../packages/shared/src/css-nesting'

const CSS_ATTRIBUTE = /(style|sizes|media)(?=\s*=)/gi
const STYLE_ATTR_PRESCREEN_RE = /(?:style|sizes|media)\s*=/gi
const STYLE_TAG_OPEN_RE = /<style(?=[\t\n\f\r />])/gi
const STYLE_TAG_CLOSE_RE = /<\/style(?=[\t\n\f\r />])/gi
const FOREIGN_CONTENT_TAG_RE = /<(?:svg|math)(?=[\t\n\f\r />])/i

// Matches packages/shared/src/css-nesting.ts limits (MAX_BRACKETS = 8, MAX_RULES = 32).
// An attribute value with <= 8 open `(`/ `[` (including any entity that could decode to one)
// and <= 40 total open `{`/`(`/ `[` cannot possibly trip isNestedTooDeep().
const SAFE_MAX_OPEN_BRACKETS = 8
const SAFE_MAX_TOTAL_OPEN = 40

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

/**
 * Checks if `html` at `ampIdx` (`&`) is a common HTML entity that can never decode to
 * `(`, `[`, or `{`. Returns the character length after `&` to skip, or 0 if unknown/suspicious.
 */
function matchHarmlessEntityLen(html: string, ampIdx: number, end: number): number {
  const rem = end - ampIdx - 1
  if (rem < 3) return 0
  const c1 = html.charCodeAt(ampIdx + 1) | 32
  if (c1 === 113) {
    // quot;
    if (rem >= 5 && html.slice(ampIdx + 1, ampIdx + 6).toLowerCase() === 'quot;') return 5
    return 0
  }
  if (c1 === 97) {
    // amp; or apos;
    if (rem >= 4 && html.slice(ampIdx + 1, ampIdx + 5).toLowerCase() === 'amp;') return 4
    if (rem >= 5 && html.slice(ampIdx + 1, ampIdx + 6).toLowerCase() === 'apos;') return 5
    return 0
  }
  if (c1 === 110) {
    // nbsp;
    if (rem >= 5 && html.slice(ampIdx + 1, ampIdx + 6).toLowerCase() === 'nbsp;') return 5
    return 0
  }
  if (c1 === 108) {
    // lt;
    if (html.slice(ampIdx + 1, ampIdx + 4).toLowerCase() === 'lt;') return 3
    return 0
  }
  if (c1 === 103) {
    // gt;
    if (html.slice(ampIdx + 1, ampIdx + 4).toLowerCase() === 'gt;') return 3
    return 0
  }
  if (html.charCodeAt(ampIdx + 1) === 35) {
    // Common numeric entities for ", ', nbsp
    if (rem >= 4) {
      const s4 = html.slice(ampIdx + 1, ampIdx + 5)
      if (s4 === '#34;' || s4 === '#39;') return 4
    }
    if (rem >= 5) {
      const s5 = html.slice(ampIdx + 1, ampIdx + 6).toLowerCase()
      if (s5 === '#160;' || s5 === '#x22;' || s5 === '#x27;' || s5 === '#xa0;') return 5
    }
  }
  return 0
}

function isAttrValueProvablyShallow(html: string, valStart: number, valEnd: number): boolean {
  let openBrackets = 0
  let openBraces = 0
  let suspiciousEntities = 0
  let hasEntity = false

  for (let i = valStart; i < valEnd; i++) {
    const code = html.charCodeAt(i)
    if (code === 40 || code === 91) {
      openBrackets++
    } else if (code === 123) {
      openBraces++
    } else if (code === 38) {
      hasEntity = true
      const skip = matchHarmlessEntityLen(html, i, valEnd)
      if (skip > 0) {
        i += skip
      } else {
        suspiciousEntities++
      }
    }
  }

  if (
    openBrackets + suspiciousEntities <= SAFE_MAX_OPEN_BRACKETS &&
    openBraces + openBrackets + suspiciousEntities <= SAFE_MAX_TOTAL_OPEN
  ) {
    return true
  }

  // Entities might decode into quotes/brackets that alter CSS nesting — let DOMParser decode them.
  if (hasEntity) return false
  return !isNestedTooDeep(html.slice(valStart, valEnd))
}

/**
 * Sound linear pre-screen: returns true ONLY when it is mathematically impossible for any
 * `<style>` block or `style`/`sizes`/`media` attribute in `html` to trip `isNestedTooDeep`.
 * Any ambiguous, deeply nested, foreign-content, or entity-obfuscated markup returns false
 * so the full `DOMParser` check runs unchanged.
 */
function canSkipLimitStylesDomParse(html: string): boolean {
  // Foreign content (<svg>/<math>) decodes HTML entities inside <style>; always use DOMParser
  if (FOREIGN_CONTENT_TAG_RE.test(html)) return false

  // 1. Verify every <style> element body directly with isNestedTooDeep
  STYLE_TAG_OPEN_RE.lastIndex = 0
  let openMatch = STYLE_TAG_OPEN_RE.exec(html)
  while (openMatch !== null) {
    let pos = openMatch.index + 6
    let quote = 0
    while (pos < html.length) {
      const code = html.charCodeAt(pos)
      if (quote) {
        if (code === 62) {
          // `>` inside a quoted attribute on <style ...>: fall back to DOMParser
          return false
        }
        if (code === quote) quote = 0
      } else if (code === 34 || code === 39) {
        quote = code
      } else if (code === 62) {
        break
      }
      pos++
    }
    if (quote !== 0 || pos >= html.length) return false

    const contentStart = pos + 1
    STYLE_TAG_CLOSE_RE.lastIndex = contentStart
    const closeMatch = STYLE_TAG_CLOSE_RE.exec(html)
    const contentEnd = closeMatch ? closeMatch.index : html.length

    // Look ahead from right after this opening tag: if another `<style` appears before
    // `</style>` (e.g. a fake `<style>/*` inside an attribute, HTML comment, or raw-text
    // element before a real `<style>`), fall back to DOMParser immediately so an unclosed
    // comment/string can never mask a real stylesheet and repeated `<style>` tags stay O(N).
    STYLE_TAG_OPEN_RE.lastIndex = contentStart
    const nextOpen = STYLE_TAG_OPEN_RE.exec(html)
    if (nextOpen && nextOpen.index < contentEnd) return false

    if (contentEnd - contentStart > SAFE_MAX_OPEN_BRACKETS) {
      const css = html.slice(contentStart, contentEnd)
      if ((css.includes('(') || css.includes('[') || css.includes('{')) && isNestedTooDeep(css)) {
        return false
      }
    }

    openMatch = nextOpen
  }

  // 2. Verify every style=, sizes=, and media= attribute value
  const attrScanBudget = html.length * 2 + 65536
  let attrCharsScanned = 0
  STYLE_ATTR_PRESCREEN_RE.lastIndex = 0
  let attrMatch: RegExpExecArray | null
  while ((attrMatch = STYLE_ATTR_PRESCREEN_RE.exec(html)) !== null) {
    let pos = STYLE_ATTR_PRESCREEN_RE.lastIndex
    while (pos < html.length && isAsciiWhitespace(html.charCodeAt(pos))) pos++
    if (pos >= html.length) break

    const ch = html.charCodeAt(pos)
    if (ch === 34 || ch === 39) {
      const quote = ch === 34 ? '"' : "'"
      const valStart = pos + 1
      const valEnd = html.indexOf(quote, valStart)
      if (valEnd === -1) return false
      attrCharsScanned += valEnd - valStart
      if (attrCharsScanned > attrScanBudget) return false
      if (!isAttrValueProvablyShallow(html, valStart, valEnd)) return false
    } else {
      const valStart = pos
      let valEnd = pos
      while (valEnd < html.length) {
        const code = html.charCodeAt(valEnd)
        if (isAsciiWhitespace(code) || code === 62) break
        valEnd++
      }
      attrCharsScanned += valEnd - valStart
      if (attrCharsScanned > attrScanBudget) return false
      if (!isAttrValueProvablyShallow(html, valStart, valEnd)) return false
    }
  }

  return true
}

/**
 * The same HTML, or without any styles when they nest too deep. The browser reads styles while it
 * reads HTML, so this comes first: a first reading looks at them under names that mean nothing to it.
 */
export function limitStyles(html: string): string {
  if (!/style|sizes|media/i.test(html)) return html
  if (canSkipLimitStylesDomParse(html)) return html
  const inert = html.replace(/<(\/?)style(?=[\s/>])/gi, '<$1noembed').replace(CSS_ATTRIBUTE, 'data-css-$1')
  const doc = new DOMParser().parseFromString(inert, 'text/html')
  for (const el of doc.querySelectorAll('noembed, [data-css-style], [data-css-sizes], [data-css-media]')) {
    if (el.localName === 'noembed' && isNestedTooDeep(el.textContent || '')) return inert
    for (const name of ['data-css-style', 'data-css-sizes', 'data-css-media']) {
      if (isNestedTooDeep(el.getAttribute(name) || '')) return inert
    }
  }
  return html
}

/** Reads HTML that someone else wrote, without running or loading anything in it */
export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(limitStyles(html), 'text/html')
}
