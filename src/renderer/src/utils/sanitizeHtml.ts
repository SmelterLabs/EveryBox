import DOMPurify from 'dompurify'
import { isNestedTooDeep } from '../../../../packages/shared/src/css-nesting'
import { isDesignedMarketingEmail } from './emailDarkMode'
import { limitStyles } from './parseHtml'

// DOMPurify validates ALLOWED_URI_REGEXP against non-URI HTML layout attributes as well
// (width, height, align, valign, cellpadding, cellspacing, border, bgcolor, dir, target, etc.).
// Allow safe URI schemes plus non-scheme values (no leading "scheme:"), while enforcing the
// strict URI allowlist on actual URI-bearing attributes in afterSanitizeAttributes.
const EMAIL_ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,|cid:|#|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i

// Every URL in an email must name its scheme. A relative URL would resolve against the
// app's own file: page, so "/\server\share\x.png" becomes a network-share request and
// "/C:/..." a local file.
const STRICT_EMAIL_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,|cid:|#)/i

const SAFE_CSS_URL = String.raw`(?:https?:|cid:|data:image\/(?:png|jpe?g|gif|webp|bmp|avif)[;,])`
const UNSAFE_CSS_URL_RE = new RegExp(String.raw`url\((?!['"]?${SAFE_CSS_URL})`, 'gi')
const DANGEROUS_CSS_HINT_RE =
  /[\\<]|\/\*|@import|image-set|cross-fade|\bsrc\s*\(|expression\s*\(|behavior\s*:|-moz-binding\s*:|url\s*\(|:host|app-region/i
const QUOTED_FORBIDDEN_STYLE_PROP_RE =
  /^(?:--.*|position|z-index|top|right|bottom|left|inset.*|(?:-(?:webkit|moz|ms|o)-)?transform.*|translate|rotate|scale|float|offset.*)$/
const QUOTED_STYLE_HINT_RE =
  /(?:--|\b(?:position|z-index|top|right|bottom|left|inset|transform|translate|rotate|scale|float|offset|margin)|\\|\/\*)/i

const URI_ATTRIBUTES = ['href', 'src', 'background', 'cite', 'poster']

const PRESERVED_BODY_ATTRS = ['style', 'bgcolor', 'background', 'text', 'dir', 'lang', 'class', 'id'] as const

export interface SanitizedEmailHtml {
  html: string
  remoteBlocked: boolean
  bodyAttrs: Record<string, string>
  isDesigned: boolean
}

let hooksRegistered = false

// The hooks are registered once and shared by every call, so each email sanitize call sets
// whether web content is blocked here and reads back whether anything was removed.
let remotePolicy = { block: false, blocked: false }

// CSS lets any character be written as a backslash escape (`u\72l(` is `url(`), which a
// text filter cannot see. Resolve every escape first so the filters below read the same
// text the browser will. An escaped quote, line break, bracket or semicolon is only ever text, so
// it becomes a space: written out it would start or end a string, a block or a declaration.
function decodeCssEscapes(css: string): string {
  if (!css.includes('\\')) return css
  return css.replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S])|$)/gi, (_match, hex?: string, char?: string) => {
    if (hex) {
      const code = parseInt(hex, 16)
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd'
      return String.fromCodePoint(code).replace(/["';{}()[\]\n\r\f]/, ' ')
    }
    return char === undefined || /[\n\r\f]/.test(char) ? '' : char.replace(/["';{}()[\]]/, ' ')
  })
}

function stripDangerousCss(css: string): string {
  if (!DANGEROUS_CSS_HINT_RE.test(css)) return css
  return decodeCssEscapes(css)
    // Decoding can itself produce a backslash (`\5c 72` becomes `\72`), which the browser would
    // decode again into a letter the filters below never saw. Nothing legitimate needs one here.
    .replace(/\\/g, '')
    // A comment is no token at all, so `app-region/**/:` and `:/**/host` read as one word to
    // the browser. Each comment becomes a space (an unclosed one runs to the end) before any
    // filter below; this comes after the backslash removal, which can turn `/\*` into `/*`.
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    // Remove @import rules that can fetch remote stylesheets or exfiltrate data. A space stays, so
    // the text on both sides cannot join into a word these filters are looking for.
    .replace(/@import\b[^;]*(?:;|$)/gi, ' ')
    // Functions that accept a bare string as an address, bypassing the url() check below
    .replace(/(?:-webkit-)?image-set\s*\(|(?:-webkit-)?cross-fade\s*\(|\bsrc\s*\(/gi, 'blocked(')
    // Remove legacy/IE expression(), behavior:, -moz-binding
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/behavior\s*:/gi, 'blocked:')
    .replace(/-moz-binding\s*:/gi, 'blocked:')
    // White space around the address goes first: a pattern that allows for it in two places takes
    // quadratic time on a long run of spaces
    .replace(/url\s*\(\s*(['"]?)\s*/gi, 'url($1')
    // Neutralize every CSS url(...) that is not a web or inline-image address
    .replace(UNSAFE_CSS_URL_RE, 'url(blocked:')
    // Web addresses as well while remote content is blocked for this message
    .replace(/url\((['"]?)https?:/gi, (match, quote: string) => {
      if (!remotePolicy.block) return match
      remotePolicy.blocked = true
      return `url(${quote}blocked:`
    })
    // The message box belongs to the reader: no rule in the email may select it
    .replace(/:host(?:-context)?\b/gi, ':not(*)')
    // A drag region would turn clicks on the message into window moves
    .replace(/(?:-webkit-)?app-region\s*:/gi, 'blocked:')
    // A decoded "<" must not be able to end the <style> element when this is written back
    .replace(/</g, '\\3c ')
}

const NESTED_AT_RULES = /^@(?:media|supports|layer|container|document|scope)\b/i

function remapSingleSelector(selector: string): string {
  // Rewrite standalone `html` and `body` type selectors to `.email-root` while skipping
  // quoted strings and `[...]` attribute selectors.
  let out = ''
  let i = 0
  let attrDepth = 0
  let quote: string | null = null

  while (i < selector.length) {
    const ch = selector[i]
    if (quote) {
      out += ch
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '[') {
      attrDepth++
      out += ch
      i++
      continue
    }
    if (ch === ']') {
      if (attrDepth > 0) attrDepth--
      out += ch
      i++
      continue
    }

    if (attrDepth === 0) {
      const rest = selector.slice(i)
      const match = rest.match(/^(?:html|body)(?![a-z0-9_-])/i)
      if (match) {
        const prev = i > 0 ? selector[i - 1] : ''
        // Only treat as a type selector when preceded by start, whitespace, combinator, or `(`
        if (!prev || /[\s>+~(]/.test(prev)) {
          out += '.email-root'
          i += match[0].length
          continue
        }
      }
    }

    out += ch
    i++
  }

  // Collapse redundant `html body` / `html > body` remaps into a single `.email-root`
  return out.replace(/\.email-root(?:\s*(?:>\s*)?\.email-root)+/g, '.email-root')
}

function remapSelectorList(prelude: string): string {
  const parts: string[] = []
  let current = ''
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null

  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i]
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(') parenDepth++
    else if (ch === ')' && parenDepth > 0) parenDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']' && bracketDepth > 0) bracketDepth--

    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)

  const seen = new Set<string>()
  const remapped: string[] = []
  const lastPart = parts[parts.length - 1]
  const lastTrailing = lastPart.slice(lastPart.trimEnd().length)
  for (const part of parts) {
    const leading = part.slice(0, part.length - part.trimStart().length)
    const trailing = part.slice(part.trimEnd().length)
    const trimmed = part.trim()
    if (!trimmed) {
      remapped.push(part)
      continue
    }
    const next = remapSingleSelector(trimmed)
    if (seen.has(next)) continue
    seen.add(next)
    remapped.push(`${leading}${next}${trailing}`)
  }

  let joined = remapped.join(',')
  if (lastTrailing && !joined.endsWith(lastTrailing)) {
    joined = joined.trimEnd() + lastTrailing
  }
  return joined
}

/**
 * Remaps `html` and `body` selectors in sanitized `<style>` blocks to `.email-root`
 * so document-level email styles (canvas background, default font, margins) apply
 * faithfully inside the Shadow DOM container.
 */
export function remapDocumentSelectors(css: string): string {
  if (!/\b(?:html|body)\b/i.test(css)) return css

  // How many @media-like blocks are open. A counter, not recursion: an email can nest them without end.
  const parseBlock = (src: string): string => {
    let openBlocks = 0
    let out = ''
    let prelude = ''
    let i = 0
    let quote: string | null = null

    while (i < src.length) {
      const ch = src[i]
      if (quote) {
        prelude += ch
        if (ch === quote) quote = null
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        prelude += ch
        i++
        continue
      }
      if (ch === '}') {
        out += prelude
        if (openBlocks === 0) return out
        openBlocks -= 1
        out += '}'
        prelude = ''
        i++
        continue
      }
      if (ch === ';') {
        out += prelude + ';'
        prelude = ''
        i++
        continue
      }
      if (ch === '{') {
        const trimmedPrelude = prelude.trim()
        if (trimmedPrelude.startsWith('@')) {
          out += prelude + '{'
          if (NESTED_AT_RULES.test(trimmedPrelude)) {
            openBlocks += 1
            i++
          } else {
            // Non-nested at-rule (@font-face, @keyframes, @page): copy verbatim until matching `}`
            let depth = 1
            let j = i + 1
            let innerQuote: string | null = null
            while (j < src.length && depth > 0) {
              const c = src[j]
              if (innerQuote) {
                if (c === innerQuote) innerQuote = null
              } else if (c === '"' || c === "'") {
                innerQuote = c
              } else if (c === '{') {
                depth++
              } else if (c === '}') {
                depth--
              }
              j++
            }
            out += src.slice(i + 1, j)
            i = j
          }
          prelude = ''
          continue
        }

        // Regular style rule: remap selector prelude, copy declaration block verbatim
        out += remapSelectorList(prelude) + '{'
        let depth = 1
        let j = i + 1
        let innerQuote: string | null = null
        while (j < src.length && depth > 0) {
          const c = src[j]
          if (innerQuote) {
            if (c === innerQuote) innerQuote = null
          } else if (c === '"' || c === "'") {
            innerQuote = c
          } else if (c === '{') {
            depth++
          } else if (c === '}') {
            depth--
          }
          j++
        }
        out += src.slice(i + 1, j)
        i = j
        prelude = ''
        continue
      }

      prelude += ch
      i++
    }

    return out + prelude
  }

  return parseBlock(css)
}

function ensureHooks(): void {
  if (hooksRegistered) return
  hooksRegistered = true

  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'style' && node.textContent) {
      const css = stripDangerousCss(node.textContent)
      node.textContent = isNestedTooDeep(css) ? '' : remapDocumentSelectors(css)
    }
  })

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node instanceof Element) {
      const styleAttr = node.getAttribute('style')
      if (styleAttr) {
        const css = stripDangerousCss(styleAttr)
        if (css.length > 8 && (css.includes('(') || css.includes('[') || css.includes('{')) && isNestedTooDeep(css)) {
          node.removeAttribute('style')
        } else if (css !== styleAttr) {
          node.setAttribute('style', css)
        }
      }
      for (const attr of URI_ATTRIBUTES) {
        const val = node.getAttribute(attr)
        if (val !== null) {
          const trimmed = val.trim()
          if (trimmed && !STRICT_EMAIL_URI_REGEXP.test(trimmed)) {
            node.removeAttribute(attr)
          } else if (remotePolicy.block && attr !== 'href' && attr !== 'cite' && /^https?:/i.test(trimmed)) {
            node.removeAttribute(attr)
            remotePolicy.blocked = true
          }
        }
      }
      const srcset = node.getAttribute('srcset')
      if (srcset !== null) {
        const safeParts = srcset
          .split(',')
          .map((part) => part.trim())
          .filter((part) => {
            const url = part.split(/\s+/)[0] || ''
            if (!url || !STRICT_EMAIL_URI_REGEXP.test(url)) return false
            if (remotePolicy.block && /^https?:/i.test(url)) {
              remotePolicy.blocked = true
              return false
            }
            return true
          })
        if (safeParts.length > 0) {
          node.setAttribute('srcset', safeParts.join(', '))
        } else {
          node.removeAttribute('srcset')
        }
      }
      // Hover text inside a link would hide the destination set below
      if (node.tagName !== 'A' && node.hasAttribute('title') && node.closest('a')) node.removeAttribute('title')
      if (node.tagName === 'A') {
        node.setAttribute('rel', 'noopener noreferrer')
        // The hover text is the real destination, whatever the link text or the sender's own title says
        const href = node.getAttribute('href') || ''
        if (/^https?:/i.test(href) && URL.canParse(href)) node.setAttribute('title', `Opens ${new URL(href).host}`)
        else node.removeAttribute('title')
      }
    }
  })
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function plainTextToSafeHtml(text: string): string {
  if (!text) return ''
  return `<p>${escapeHtml(text).replace(/\r?\n/g, '<br/>')}</p>`
}

const EMAIL_FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'base',
  'meta',
  'link',
  'title',
  'noscript',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'svg',
  'math',
  // Image maps are links the reader's click handling does not see
  'map',
  'area'
]

function sanitizeToDocument(rawHtml: string, forbiddenTags: string[]): HTMLElement {
  ensureHooks()
  return DOMPurify.sanitize(limitStyles(rawHtml), {
    USE_PROFILES: { html: true },
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ADD_TAGS: ['style'],
    FORBID_TAGS: forbiddenTags,
    FORBID_ATTR: [
      'srcdoc',
      'formaction',
      'xlink:href',
      'xmlns',
      'action',
      'method',
      'autofocus',
      'autoplay',
      'usemap',
      'ping'
    ],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: EMAIL_ALLOWED_URI_REGEXP
  }) as unknown as HTMLElement
}

/**
 * Someone else's mail, made safe to travel inside the person's own message. A style element or an
 * open dialog in it would reach the whole message in the recipient's client, and a positioned,
 * shifted or floated element could cover the words above, so none of these stay. The checks run on
 * the tree that is written out: written out and read again, other markup can turn into elements.
 */
export function sanitizeQuotedHtml(rawHtml: string): string {
  if (!rawHtml) return ''
  remotePolicy = { block: false, blocked: false }
  const docEl = sanitizeToDocument(rawHtml, [...EMAIL_FORBIDDEN_TAGS, 'style', 'template', 'dialog'])
  const body = docEl.querySelector('body') || docEl
  body.querySelectorAll<HTMLElement>('[style]').forEach((el) => {
    const rawStyle = el.getAttribute('style')
    if (!rawStyle) return
    const hasMixedQuotes = rawStyle.includes('"') && rawStyle.includes("'")
    if (!hasMixedQuotes && !QUOTED_STYLE_HINT_RE.test(rawStyle)) return

    const style = el.style
    let dirty = false
    for (const name of Array.from(style)) {
      const value = style.getPropertyValue(name)
      if (
        QUOTED_FORBIDDEN_STYLE_PROP_RE.test(name) ||
        (name.startsWith('margin') && (value === '' || value.includes('-'))) ||
        // Written with an escape, it could read differently in another client
        value.includes('\\')
      ) {
        style.removeProperty(name)
        dirty = true
      }
    }
    if (dirty) {
      if (style.cssText) el.setAttribute('style', style.cssText)
      else el.removeAttribute('style')
    }
  })
  return body.innerHTML
}

// With blockRemote, nothing in the result makes a network request when shown: web addresses
// are removed from image attributes and CSS; attached (cid:) and inline images stay.
export function sanitizeEmailHtml(
  rawHtml: string,
  { blockRemote = false } = {}
): SanitizedEmailHtml {
  if (!rawHtml) return { html: '', remoteBlocked: false, bodyAttrs: {}, isDesigned: false }
  remotePolicy = { block: blockRemote, blocked: false }
  const docEl = sanitizeToDocument(rawHtml, EMAIL_FORBIDDEN_TAGS)

  const headEl = docEl.querySelector('head')
  const bodyEl = docEl.querySelector('body') || docEl

  const headStyleEls = headEl ? Array.from(headEl.querySelectorAll('style')) : []
  const headStyles = headStyleEls.map((s) => s.outerHTML).join('')

  const bodyAttrs: Record<string, string> = {}
  for (const attr of PRESERVED_BODY_ATTRS) {
    const val = bodyEl.getAttribute(attr)
    if (val !== null && val.trim() !== '') {
      bodyAttrs[attr] = val
    }
  }
  // Inherit dir / lang from <html> when not set on <body>
  for (const attr of ['dir', 'lang'] as const) {
    if (!bodyAttrs[attr]) {
      const val = docEl.getAttribute(attr)
      if (val !== null && val.trim() !== '') {
        bodyAttrs[attr] = val
      }
    }
  }

  const isDesigned = isDesignedMarketingEmail(bodyEl, bodyAttrs, headStyleEls)
  const html = `${headStyles}${bodyEl.innerHTML}`
  const remoteBlocked = remotePolicy.blocked
  remotePolicy = { block: false, blocked: false }
  return { html, remoteBlocked, bodyAttrs, isDesigned }
}
