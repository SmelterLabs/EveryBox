import { DecodingMode, EntityDecoder, htmlDecodeTree } from 'entities/lib/decode.js'
import { decodeHtmlEntities, isNestedTooDeep, type EveryBoxThemeTokens } from '@everybox/shared'
import { findBareHttpsLinks } from './bareLinks'

// Formatting elements an email body may keep. Any other tag is dropped and its text kept.
const KEPT_TAGS = new Set([
  'a', 'abbr', 'b', 'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'div', 'dl', 'dt', 'em', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img',
  'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'wbr'
])
// Elements dropped together with everything inside them.
const DROPPED_WITH_CONTENT = new Set([
  'script', 'title', 'template', 'noscript', 'textarea', 'select', 'svg', 'math', 'iframe', 'object',
  'noembed', 'noframes', 'xmp'
])
const KEPT_ATTRIBUTES = new Set([
  'align', 'alt', 'background', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'class', 'color', 'colspan', 'dir',
  'face', 'height', 'href', 'lang', 'rowspan', 'size', 'src', 'srcset', 'style', 'title', 'valign', 'width'
])
// Match desktop's raster-only data:image allowlist so data:image/svg+xml is never rendered.
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i
// The values of `position` that cannot lay an element over the rest of the message or the app
const SAFE_CSS_POSITION = 'static|relative|sticky|inherit|initial|unset|revert'
const SAFE_CSS_URL = String.raw`(?:https:|cid:|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,)`

// Precompiled linear-time CSS sanitizer patterns (reused across every style attribute and <style> block)
const CSS_ESCAPE_RE = /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S])|$)/gi
const CSS_COMMENT_RE = /\/\*[\s\S]*?(?:\*\/|$)/g
const CSS_IMPORT_RE = /@import\b[^;]*(?:;|$)/gi
const CSS_UNSAFE_POSITION_RE = new RegExp(
  String.raw`(^|[^\w-])position\s*:(?!\s*(?:${SAFE_CSS_POSITION})\s*(?:[!;})]|$))[^;}){"']*`,
  'gi'
)
const CSS_BLOCKED_FUNC_RE = /(?:-webkit-)?image-set\s*\(|(?:-webkit-)?cross-fade\s*\(|\bsrc\s*\(|expression\s*\(/gi
const CSS_BLOCKED_PROP_RE = /(?:behavior|-moz-binding)\s*:/gi
const CSS_URL_OPEN_RE = /url\s*\(\s*(['"]?)\s*/gi
const CSS_URL_PROTO_REL_RE = /url\((['"]?)\/\//gi
const CSS_URL_UNSAFE_RE = new RegExp(String.raw`url\((['"]?)(?!['"]?${SAFE_CSS_URL})`, 'gi')
const CSS_URL_HTTPS_RE = /url\((['"]?)https:/gi
// Neutralize viewport-height units (vh/dvh/svh/lvh) so embedded auto-sized WebViews never loop.
// Leading delimiters keep matching strictly linear even on adversarial digit runs.
const CSS_HEIGHT_VH_PROP_RE = /(^|[^\w-])((?:min-|max-)?height)\s*:\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[dsl]?vh)\b/gi
const CSS_ANY_VH_RE = /(^|[\s:,(+])(?:-?(?:\d+(?:\.\d+)?|\.\d+))(?:[dsl]?vh)\b(?!\.)/gi
const CSS_HAS_POSITION_RE = /position/i
const CSS_HAS_URL_RE = /url/i
const CSS_HAS_VH_RE = /vh\b/i
const CSS_HAS_BLOCKED_FUNC_RE = /(?:image-set|cross-fade|\bsrc\s*\(|expression)/i
const CSS_HAS_BLOCKED_PROP_RE = /(?:behavior|-moz-binding)/i

// Dark-mode normalization matchers emitted as two direct classes (.eb-dm-bg, .eb-dm-fg)
// instead of 55 case-insensitive [style*=... i] attribute selectors.
export const DARK_MODE_BG_CLASS = 'eb-dm-bg'
export const DARK_MODE_FG_CLASS = 'eb-dm-fg'

const DARK_MODE_LIGHT_BGCOLORS = new Set([
  '#ffffff', '#fff', 'white', '#fefefe', '#fdfdfd', '#fcfcfc', '#fafafa', '#f9f9f9',
  '#f8f9fa', '#f7f7f7', '#f5f5f5', '#f4f4f4', '#f2f2f2', '#f0f0f0', '#eeeeee', '#eee'
])
const DARK_MODE_DARK_FONT_COLORS = new Set([
  '#000000', '#000', 'black', '#111111', '#222222', '#333333', '#444444'
])
const DARK_MODE_LIGHT_BG_STYLE_RE =
  /(?:^|[;\s])(?:background:\s*(?:#fff|white)|background-color:\s*(?:#fff|white|rgb\(255|rgb\(250|rgb\(24|#f))/i
const DARK_MODE_DARK_TEXT_STYLE_RE =
  /(?:^|[;\s])color:\s*(?:#000|#111|#1a|#222|#212|#333|#444|black|rgb\(0,|rgb\([1-5])/i

// Pre-checks for bare-link detection in linkifyHtmlText.
// No HTML named entity decodes to ASCII letters, so a text chunk without `https`, `www`, or `&#`
// cannot decode to a bare https:// or www. link.
const BARE_LINK_FAST_RE = /https:\/\/|www\./i
const BARE_LINK_ENTITY_HINT_RE = /https|www|&#/i

// Hoisted EntityDecoder reused across all text chunks (linkifyHtmlText is synchronous and non-reentrant).
let decodedEntityBuf = ''
const sharedEntityDecoder = new EntityDecoder(htmlDecodeTree, (codePoint) => {
  decodedEntityBuf += String.fromCodePoint(codePoint)
})

export const EMAIL_WEBVIEW_MIN_HEIGHT = 60
export const EMAIL_WEBVIEW_MAX_HEIGHT = 24000
export const EMAIL_WEBVIEW_HEIGHT_DEADBAND = 1

/**
 * Resolves the next WebView height from a document-reported content height without adding
 * viewport-expanding padding (breathing space lives on the outer RN container instead),
 * enforcing [60, 24000] bounds and a 1 px deadband to prevent subpixel churn.
 */
export function resolveWebViewHeight(prevHeight: number, reportedHeight: number): number {
  if (!Number.isFinite(reportedHeight) || reportedHeight <= 40) return prevHeight
  const next = Math.min(
    Math.max(Math.ceil(reportedHeight), EMAIL_WEBVIEW_MIN_HEIGHT),
    EMAIL_WEBVIEW_MAX_HEIGHT
  )
  return Math.abs(next - prevHeight) <= EMAIL_WEBVIEW_HEIGHT_DEADBAND ? prevHeight : next
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45
  )
}

function isHtmlWhitespace(code: number): boolean {
  if (code <= 32) {
    return code === 32 || (code >= 9 && code <= 13)
  }
  return code >= 160 && /\s/.test(String.fromCharCode(code))
}

/** Lowercases ASCII letters only, returning the original string with zero allocation when already lowercase. */
function asciiLower(s: string): string {
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k)
    if (c >= 65 && c <= 90) {
      let out = s.slice(0, k)
      for (let m = k; m < s.length; m++) {
        const ch = s.charCodeAt(m)
        out += ch >= 65 && ch <= 90 ? String.fromCharCode(ch + 32) : s[m]
      }
      return out
    }
  }
  return s
}

/** Finds `</tagNameLower` case-insensitively in `html` without copying or lowercasing the whole document. */
function findClosingTagStart(html: string, tagNameLower: string, fromIndex: number): number {
  const tagLen = tagNameLower.length
  const htmlLen = html.length
  let pos = html.indexOf('</', fromIndex)
  while (pos !== -1) {
    if (pos + 2 + tagLen <= htmlLen) {
      let match = true
      for (let k = 0; k < tagLen; k++) {
        let c = html.charCodeAt(pos + 2 + k)
        if (c >= 65 && c <= 90) c += 32
        if (c !== tagNameLower.charCodeAt(k)) {
          match = false
          break
        }
      }
      if (match) return pos
    }
    pos = html.indexOf('</', pos + 2)
  }
  return -1
}

function normalizeImageUrl(rawValue: string): string {
  const rawUrl = (rawValue.indexOf('&') === -1 ? rawValue : decodeHtmlEntities(rawValue)).trim()
  return /^\/\/[^\s]+/.test(rawUrl) ? `https:${rawUrl}` : rawUrl
}

function isSafeInlineImageUrl(url: string): boolean {
  return SAFE_DATA_IMAGE_URI_RE.test(url) || /^cid:/i.test(url)
}

/**
 * Splits an HTML srcset attribute into candidate strings without breaking URLs that contain
 * commas (such as image-proxy URLs like `https://cdn.example/w_183,c_limit/photo.jpg 183w`).
 */
function splitSrcsetCandidates(raw: string): string[] {
  const parts: string[] = []
  let start = 0
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && (raw.charCodeAt(i) === 44 || isHtmlWhitespace(raw.charCodeAt(i)))) i++
    if (i >= len) break
    start = i
    // Read URL token (stops at whitespace; trailing commas belong to candidate separator)
    while (i < len && !isHtmlWhitespace(raw.charCodeAt(i))) i++
    // If URL ended with commas (no descriptor), split right after URL
    let urlEnd = i
    while (urlEnd > start && raw[urlEnd - 1] === ',') urlEnd--
    if (urlEnd < i) {
      parts.push(raw.slice(start, urlEnd))
      continue
    }
    // Otherwise read optional descriptor up to the next comma
    while (i < len && raw[i] !== ',') i++
    parts.push(raw.slice(start, i).trim())
    if (i < len && raw[i] === ',') i++
  }
  return parts.filter(Boolean)
}

function sanitizeSrcset(
  rawValue: string,
  allowRemoteImages: boolean
): { value: string | null; hadBlockedImages: boolean } {
  const decoded = (rawValue.indexOf('&') === -1 ? rawValue : decodeHtmlEntities(rawValue)).trim()
  if (!decoded) return { value: null, hadBlockedImages: false }
  let hadBlockedImages = false
  const kept: string[] = []
  for (const part of splitSrcsetCandidates(decoded)) {
    const match = part.match(/^(\S+)(?:\s+(\d+(?:\.\d+)?[wx]))?$/i)
    if (!match) continue
    const url = normalizeImageUrl(match[1])
    const descriptor = match[2]
    if (isSafeInlineImageUrl(url) || (allowRemoteImages && /^https:\/\//i.test(url))) {
      kept.push(descriptor ? `${url} ${descriptor}` : url)
    } else if (/^https:\/\//i.test(url)) {
      hadBlockedImages = true
    }
  }
  return { value: kept.length > 0 ? kept.join(', ') : null, hadBlockedImages }
}

function decodeCssEscapes(css: string): string {
  return css.replace(CSS_ESCAPE_RE, (_match, hex?: string, char?: string) => {
    if (hex) {
      const code = parseInt(hex, 16)
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code)
    }
    return char === undefined || /[\n\r\f]/.test(char) ? '' : char
  })
}

// Every pattern here must take linear time however the CSS is written: none may scan ahead for a closing
// bracket, or allow for white space in two places next to each other.
function sanitizeEmailCss(
  css: string,
  allowRemoteImages: boolean
): { css: string; hadBlockedImages: boolean } {
  if (!css) return { css: '', hadBlockedImages: false }
  let hadBlockedImages = false
  let out = css
  if (out.indexOf('\\') !== -1) {
    // Decode CSS escapes and remove leftover backslashes so they cannot re-introduce escape sequences
    out = decodeCssEscapes(out).replace(/\\/g, '')
  }
  if (out.indexOf('/*') !== -1) {
    // Strip CSS comments so `position/**/:/**/fixed` cannot split tokens
    out = out.replace(CSS_COMMENT_RE, ' ')
  }
  if (out.indexOf('@') !== -1) {
    // Remove @import rules that can fetch remote stylesheets
    // (a space stays, so the text on both sides cannot join into a word the filters look for)
    out = out.replace(CSS_IMPORT_RE, ' ')
  }
  if (CSS_HAS_POSITION_RE.test(out)) {
    // Block CSS overlay positioning that can spoof app chrome or hijack clicks, also when the value
    // comes from a variable or function this filter cannot read. The value ends at a bracket or quote too:
    // in a feature query or a selector, what follows is the rest of the style sheet
    out = out.replace(CSS_UNSAFE_POSITION_RE, '$1position: static')
  }
  if (CSS_HAS_BLOCKED_FUNC_RE.test(out)) {
    // Neutralize legacy expression/binding and unsafe CSS functions
    out = out.replace(CSS_BLOCKED_FUNC_RE, 'blocked(')
  }
  if (CSS_HAS_BLOCKED_PROP_RE.test(out)) {
    out = out.replace(CSS_BLOCKED_PROP_RE, 'blocked:')
  }
  if (CSS_HAS_URL_RE.test(out)) {
    out = out
      .replace(CSS_URL_OPEN_RE, 'url($1')
      // Upgrade protocol-relative CSS image URLs (`url(//cdn.example/x.png)`) to https
      .replace(CSS_URL_PROTO_REL_RE, 'url($1https://')
      // Neutralize CSS url(...) pointing to data:image/svg+xml or any non-allowlisted scheme
      .replace(CSS_URL_UNSAFE_RE, 'url($1blocked:')
    if (!allowRemoteImages) {
      out = out.replace(CSS_URL_HTTPS_RE, (_match, quote: string) => {
        hadBlockedImages = true
        return `url(${quote}blocked:`
      })
    }
  }
  if (CSS_HAS_VH_RE.test(out)) {
    // Neutralize viewport-height units so embedded auto-sized WebViews never enter a resize loop
    out = out
      .replace(CSS_HEIGHT_VH_PROP_RE, (_match, prefix: string, prop: string) =>
        `${prefix}${prop}: ${asciiLower(prop) === 'min-height' ? '0' : 'auto'}`
      )
      .replace(CSS_ANY_VH_RE, '$10px')
  }
  // Read by the WebView, styles nested this deep end the page or stall it for minutes
  const needsDepthCheck =
    out.indexOf('{') !== -1 || out.indexOf('(') !== -1 || out.indexOf('[') !== -1
  return { css: needsDepthCheck && isNestedTooDeep(out) ? '' : out, hadBlockedImages }
}

// Marks the links the app itself made. No attribute of this name is kept from an email.
const BARE_LINK_ATTRIBUTE = 'data-eb-link'
// Marks where Outlook starts the quoted mail, which it says with an id
const QUOTE_START_ATTRIBUTE = 'data-eb-quote-start'

// Takes the quoted mail out of a reply, by the same signs as the desktop reader: a mail app's own marker, an
// "On ... wrote:" line, an Outlook "From: Sent: To:" header, or a quote with nothing written after it.
// A message that begins with its quote is left whole.
const REMOVE_QUOTED_SCRIPT = `
    function removeQuoted() {
      var root = document.getElementById('eb-root');
      if (!root) return false;
      var order = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      var written = false, work = 0, start = null, toEnd = true, node;
      function textOf(el) { var text = el.textContent; work += text.length; return text.trim(); }
      function isAttribution(text) {
        return text.length <= 400 && (/^on\\s[^]{4,300}\\bwrote:$/i.test(text) || /^-{2,}\\s*(original|forwarded) message\\s*-{2,}$/i.test(text));
      }
      function textAfter(el) {
        var range = document.createRange();
        range.setStartAfter(el);
        range.setEndAfter(root.lastChild);
        var text = range.toString();
        work += text.length;
        return text.trim();
      }
      while ((node = order.nextNode()) && work < 2000000) {
        if (node.nodeType === 3) {
          if (node.nodeValue.trim() && node.parentNode.nodeName !== 'STYLE') written = true;
          continue;
        }
        if (node.nodeName === 'IMG') written = true;
        if (!written) continue;
        if (node.matches('.gmail_quote, .gmail_quote_container')) { start = node; toEnd = false; break; }
        if (node.matches('[${QUOTE_START_ATTRIBUTE}], .OutlookMessageHeader')) { start = node; break; }
        if (node.nodeName === 'BLOCKQUOTE') {
          if (!textAfter(node)) { start = node; break; }
          continue;
        }
        if (!/^(DIV|P|SPAN)$/.test(node.nodeName) || (node.parentNode.closest && node.parentNode.closest('blockquote'))) continue;
        var text = textOf(node);
        if (text.length > 1200) continue;
        if (isAttribution(text) && node.nextElementSibling) {
          start = node;
          toEnd = node.nextElementSibling.nodeName !== 'BLOCKQUOTE';
          if (!toEnd) { node.nextElementSibling.remove(); }
          break;
        }
        if (/^from:/i.test(text) && /(sent|date):/i.test(text) && /(to|subject):/i.test(text)) { start = node; break; }
      }
      if (!start) return false;
      while (toEnd && start.nextSibling) start.nextSibling.remove();
      start.remove();
      // With the blank lines above it
      var last = root;
      while (last.lastChild) {
        if (last.lastChild.textContent.trim() || (last.lastChild.querySelector && (last.lastChild.nodeName === 'IMG' || last.lastChild.querySelector('img')))) last = last.lastChild;
        else last.lastChild.remove();
      }
      return true;
    }`

/**
 * Puts bare web addresses in a run of text between two tags into links. The addresses are read from
 * the decoded text; the text itself is written back exactly as it came, so only the tags are new.
 */
function linkifyHtmlText(raw: string): string {
  if (raw.length < 7) return raw
  const firstAmp = raw.indexOf('&')
  if (firstAmp === -1) {
    if (!BARE_LINK_FAST_RE.test(raw)) return raw
    let out = ''
    let done = 0
    for (const { start, end, href } of findBareHttpsLinks(raw)) {
      const written = href.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      out += `${raw.slice(done, start)}<a ${BARE_LINK_ATTRIBUTE} href="${written}">${raw.slice(start, end)}</a>`
      done = end
    }
    return done === 0 ? raw : out + raw.slice(done)
  }

  if (!BARE_LINK_ENTITY_HINT_RE.test(raw)) return raw

  // Where each reference ends in the decoded text, and how much longer the raw text is up to there
  const references: Array<{ end: number; shift: number }> = []
  let text = ''
  let copied = 0
  for (let at = firstAmp; at !== -1; at = raw.indexOf('&', Math.max(copied, at + 1))) {
    decodedEntityBuf = ''
    sharedEntityDecoder.startEntity(DecodingMode.Legacy)
    const written = sharedEntityDecoder.write(raw, at + 1)
    const length = written < 0 ? sharedEntityDecoder.end() : written
    if (length === 0) continue
    text += raw.slice(copied, at) + decodedEntityBuf
    copied = at + length
    references.push({ end: text.length, shift: copied - text.length })
  }
  text += raw.slice(copied)
  if (!BARE_LINK_FAST_RE.test(text)) return raw

  let next = 0
  const rawPosition = (position: number): number => {
    while (next < references.length && references[next].end <= position) next++
    return position + (next > 0 ? references[next - 1].shift : 0)
  }
  let out = ''
  let done = 0
  for (const { start, end, href } of findBareHttpsLinks(text)) {
    const rawStart = rawPosition(start)
    const rawEnd = rawPosition(end)
    const written = href.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    out += `${raw.slice(done, rawStart)}<a ${BARE_LINK_ATTRIBUTE} href="${written}">${raw.slice(rawStart, rawEnd)}</a>`
    done = rawEnd
  }
  return done === 0 ? raw : out + raw.slice(done)
}

/**
 * Turns an email body into the complete document the reader WebView shows.
 *
 * The body goes through an allowlist tokenizer that reads the input once from start to end, so a
 * hostile message cannot stall the reader. Nothing that can navigate or fetch survives it (forms,
 * controls, meta, base, link, frames, targets, scripts), links keep only `https:` and `mailto:`
 * addresses, bare `https://` and `www.` addresses in the text become such links, and remote images
 * stay out until `allowRemoteImages`. The content policy backs this up: the only script that may run
 * is the app's own, marked with `nonce`, which must be new for every document.
 */
export function buildEmailDocument(
  rawHtml: string,
  options: {
    allowRemoteImages: boolean
    nonce: string
    theme: EveryBoxThemeTokens
    forceLightCanvas?: boolean
    /** Leaves out the earlier mail quoted under a reply; the document then reports `{ quoted: true }`. */
    hideQuoted?: boolean
  }
): { documentHtml: string; hadBlockedImages: boolean } {
  const { allowRemoteImages, nonce, theme, forceLightCanvas = false, hideQuoted = false } = options
  const useLightCanvas = forceLightCanvas || !theme.isDark
  const useDarkNormalization = theme.isDark && !forceLightCanvas
  const len = rawHtml.length
  const bodyParts: string[] = []
  let hadBlockedImages = false
  let i = 0
  let insideLink = false

  const keepText = (start: number, end: number): void => {
    if (end <= start) return
    const text = rawHtml.slice(start, end)
    bodyParts.push(insideLink ? text : linkifyHtmlText(text))
  }

  while (i < len) {
    const lt = rawHtml.indexOf('<', i)
    if (lt === -1) {
      keepText(i, len)
      break
    }
    if (lt > i) keepText(i, lt)
    i = lt + 1
    if (i >= len) {
      bodyParts.push('&lt;')
      break
    }
    const firstCode = rawHtml.charCodeAt(i)
    const isClosing = firstCode === 47 // '/'
    const nameStart = isClosing ? i + 1 : i
    if (nameStart >= len || !isAsciiAlpha(rawHtml.charCodeAt(nameStart))) {
      if (firstCode === 33 && rawHtml.startsWith('!--', i)) {
        const end = rawHtml.indexOf('-->', i + 3)
        i = end === -1 ? len : end + 3
      } else if (isClosing || firstCode === 33 || firstCode === 63) {
        // '!' = 33, '?' = 63
        const end = rawHtml.indexOf('>', i)
        i = end === -1 ? len : end + 1
      } else {
        bodyParts.push('&lt;')
      }
      continue
    }

    let j = nameStart + 1
    while (j < len && isTagNameChar(rawHtml.charCodeAt(j))) j++
    const name = asciiLower(rawHtml.slice(nameStart, j))

    const attributes: Array<[string, string]> = []
    let closed = false
    while (j < len) {
      const ch = rawHtml.charCodeAt(j)
      if (ch === 62) {
        // '>'
        closed = true
        j++
        break
      }
      if (ch === 47 || isHtmlWhitespace(ch)) {
        // '/' or whitespace
        j++
        continue
      }
      const attributeStart = j++
      while (j < len) {
        const c = rawHtml.charCodeAt(j)
        if (c === 47 || c === 62 || c === 61 || isHtmlWhitespace(c)) break
        j++
      }
      const attribute = asciiLower(rawHtml.slice(attributeStart, j))
      while (j < len && isHtmlWhitespace(rawHtml.charCodeAt(j))) j++
      let value = ''
      if (j < len && rawHtml.charCodeAt(j) === 61) {
        // '='
        j++
        while (j < len && isHtmlWhitespace(rawHtml.charCodeAt(j))) j++
        if (j < len) {
          const quote = rawHtml.charCodeAt(j)
          if (quote === 34 || quote === 39) {
            // '"' or "'"
            const end = rawHtml.indexOf(quote === 34 ? '"' : "'", j + 1)
            if (end === -1) {
              j = len
              break
            }
            value = rawHtml.slice(j + 1, end)
            j = end + 1
          } else {
            const valueStart = j
            while (j < len) {
              const c = rawHtml.charCodeAt(j)
              if (c === 62 || isHtmlWhitespace(c)) break
              j++
            }
            value = rawHtml.slice(valueStart, j)
          }
        }
      }
      attributes.push([attribute, value])
    }
    i = j
    // A tag cut off by the end of the message is dropped with whatever it swallowed.
    if (!closed) break

    if (!isClosing && (DROPPED_WITH_CONTENT.has(name) || name === 'style')) {
      const end = findClosingTagStart(rawHtml, name, i)
      const contentEnd = end === -1 ? len : end
      if (name === 'style') {
        const sanitized = sanitizeEmailCss(rawHtml.slice(i, contentEnd), allowRemoteImages)
        if (sanitized.hadBlockedImages) hadBlockedImages = true
        const safeCss = sanitized.css.indexOf('<') === -1 ? sanitized.css : sanitized.css.replace(/</g, '\\3c ')
        bodyParts.push(`<style>${safeCss}</style>`)
      }
      i = contentEnd
      continue
    }
    if (!KEPT_TAGS.has(name)) continue
    if (isClosing) {
      bodyParts.push(`</${name}>`)
      if (name === 'a') insideLink = false
      continue
    }

    // Also when the tag itself is dropped below: its text was a link's label, not a bare address
    if (name === 'a') insideLink = true
    let kept = ''
    let dropTag = false
    let existingClass: string | null = null
    let needDarkBg = false
    let needDarkFg = false

    for (let aIdx = 0; aIdx < attributes.length; aIdx++) {
      const [attribute, value] = attributes[aIdx]
      if (attribute === 'id' && /^(?:divRplyFwdMsg|appendonsend)$/.test(value)) kept += ` ${QUOTE_START_ATTRIBUTE}`
      if (!KEPT_ATTRIBUTES.has(attribute)) continue
      if (attribute === 'class') {
        if (existingClass === null) existingClass = value
        continue
      }
      if (attribute === 'style') {
        const decodedStyle = value.indexOf('&') === -1 ? value : decodeHtmlEntities(value)
        const sanitized = sanitizeEmailCss(decodedStyle, allowRemoteImages)
        if (sanitized.hadBlockedImages) hadBlockedImages = true
        if (useDarkNormalization && sanitized.css.length > 0) {
          if (!needDarkBg && DARK_MODE_LIGHT_BG_STYLE_RE.test(sanitized.css)) needDarkBg = true
          if (!needDarkFg && DARK_MODE_DARK_TEXT_STYLE_RE.test(sanitized.css)) needDarkFg = true
        }
        // Written back escaped, so the WebView reads exactly the text that was checked
        kept += ` style="${sanitized.css.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
        continue
      }
      if (attribute === 'srcset') {
        const sanitized = sanitizeSrcset(value, allowRemoteImages)
        if (sanitized.hadBlockedImages) hadBlockedImages = true
        if (sanitized.value) {
          kept += ` srcset="${sanitized.value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
        }
        continue
      }
      if (attribute !== 'href' && attribute !== 'src' && attribute !== 'background') {
        if (useDarkNormalization) {
          if (attribute === 'bgcolor' && !needDarkBg) {
            if (DARK_MODE_LIGHT_BGCOLORS.has(asciiLower(value.trim()))) needDarkBg = true
          } else if (attribute === 'color' && name === 'font' && !needDarkFg) {
            if (DARK_MODE_DARK_FONT_COLORS.has(asciiLower(value.trim()))) needDarkFg = true
          }
        }
        kept += ` ${attribute}="${value.replace(/"/g, '&quot;')}"`
        continue
      }
      // Check the decoded address and write that same decoded address back, so the WebView
      // reads exactly what was checked.
      const url =
        attribute === 'href'
          ? (value.indexOf('&') === -1 ? value : decodeHtmlEntities(value)).trim()
          : normalizeImageUrl(value)
      const written = ` ${attribute}="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
      if (attribute === 'href') {
        if (/^(?:https:\/\/|mailto:)/i.test(url)) kept += written
      } else if (attribute === 'background') {
        // HTML background attribute on table/td/th carries remote hero/card images (e.g. Zillow).
        // When blocked or disallowed, drop only the attribute so the element and its text remain.
        if (isSafeInlineImageUrl(url) || (allowRemoteImages && /^https:\/\//i.test(url))) {
          kept += written
        } else if (/^https:\/\//i.test(url)) {
          hadBlockedImages = true
        }
      } else if (isSafeInlineImageUrl(url) || (allowRemoteImages && /^https:\/\//i.test(url))) {
        kept += written
      } else {
        if (/^https:\/\//i.test(url)) hadBlockedImages = true
        dropTag = true
      }
    }

    if (!dropTag) {
      if (existingClass !== null || needDarkBg || needDarkFg) {
        const clsParts: string[] = []
        if (existingClass !== null && existingClass.length > 0) clsParts.push(existingClass)
        if (needDarkBg) clsParts.push(DARK_MODE_BG_CLASS)
        if (needDarkFg) clsParts.push(DARK_MODE_FG_CLASS)
        kept = ` class="${clsParts.join(' ').replace(/"/g, '&quot;')}"${kept}`
      }
      bodyParts.push(`<${name}${kept}>`)
    }
  }

  const body = bodyParts.join('')
  const imgSrc = allowRemoteImages ? 'data: cid: https:' : 'data: cid:'
  const baseBg = forceLightCanvas ? '#FFFFFF' : 'transparent'
  const baseText = forceLightCanvas ? '#111827' : theme.textPrimary
  const baseLink = forceLightCanvas ? '#1D4ED8' : theme.accentText
  const quoteBorder = forceLightCanvas ? '#D1D5DB' : theme.borderStrong
  const quoteText = forceLightCanvas ? '#4B5563' : theme.textSecondary
  const rootPadding = forceLightCanvas ? '12px' : '0'
  const colorScheme = useLightCanvas ? 'light' : 'dark'

  const trailingOverrideStyle = useDarkNormalization
    ? `<style>
  html, body {
    background: transparent !important;
    color: ${theme.textPrimary} !important;
  }
  html, body, #eb-root {
    height: auto !important;
    min-height: 0 !important;
  }
  #eb-root {
    color: ${theme.textPrimary};
  }
  #eb-root .${DARK_MODE_BG_CLASS} {
    background-color: ${theme.bgElevated} !important;
    color: ${theme.textPrimary} !important;
  }
  #eb-root .${DARK_MODE_FG_CLASS} {
    color: ${theme.textPrimary} !important;
  }
  #eb-root a {
    color: ${theme.accentText} !important;
  }
  #eb-root img {
    filter: none !important;
  }
  #eb-root hr {
    border-color: ${theme.borderStrong} !important;
  }
</style>`
    : `<style>
  html, body, #eb-root {
    height: auto !important;
    min-height: 0 !important;
  }
</style>`

  const documentHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src data:; form-action 'none'; base-uri 'none'" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=2.0" />
<script nonce="${nonce}">
  (function () {
    var lastSent = 0;
    var lastWinH = window.innerHeight || 0;
    var viewportStepStreak = 0;
    var windowStart = Date.now();
    var postsInWindow = 0;
    function post(message) {
      window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(message));
    }
    function measureContentHeight() {
      var root = document.getElementById('eb-root');
      if (!root) return ${EMAIL_WEBVIEW_MIN_HEIGHT};
      var rootRect = root.getBoundingClientRect ? root.getBoundingClientRect() : null;
      var boxH = rootRect ? Math.ceil(rootRect.height) : 0;
      var rangeH = 0;
      try {
        if (document.createRange && root.firstChild && rootRect) {
          var range = document.createRange();
          range.selectNodeContents(root);
          var rRect = range.getBoundingClientRect();
          if (rRect && rRect.height > 0) {
            rangeH = Math.ceil(rRect.bottom - rootRect.top);
          }
        }
      } catch (_) {}
      var scrollH = root.scrollHeight || 0;
      var winH = window.innerHeight || 0;
      var measured = Math.max(boxH, rangeH, ${EMAIL_WEBVIEW_MIN_HEIGHT});
      if (scrollH > measured && (winH === 0 || Math.abs(scrollH - winH) > 2)) {
        measured = scrollH;
      }
      return Math.min(measured, ${EMAIL_WEBVIEW_MAX_HEIGHT});
    }
${hideQuoted ? REMOVE_QUOTED_SCRIPT : ''}
    function sendHeight() {
      var measured = measureContentHeight();
      if (lastSent > 0 && Math.abs(measured - lastSent) <= ${EMAIL_WEBVIEW_HEIGHT_DEADBAND}) return;
      var winH = window.innerHeight || 0;
      if (lastSent > 0 && measured > lastSent && winH > lastWinH && Math.abs(measured - winH) <= 2) {
        viewportStepStreak++;
        if (viewportStepStreak >= 3) return;
      } else {
        viewportStepStreak = 0;
      }
      lastWinH = winH;
      var now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        postsInWindow = 0;
      }
      if (postsInWindow >= 15) return;
      postsInWindow++;
      lastSent = measured;
      post({ height: measured });
    }
    // The document never navigates: a tapped link is handed to the app, which decides what opens.
    document.addEventListener('click', function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a') : null;
      if (!link) return;
      event.preventDefault();
      if (event.isTrusted && link.href) post({ link: link.href });
    }, true);
    function watchImages() {
      var imgs = document.querySelectorAll('img');
      for (var k = 0; k < imgs.length; k++) {
        imgs[k].addEventListener('load', sendHeight);
        imgs[k].addEventListener('error', sendHeight);
      }
      if (typeof ResizeObserver === 'function') {
        var root = document.getElementById('eb-root');
        if (root) {
          try {
            new ResizeObserver(sendHeight).observe(root);
          } catch (_) {}
        }
      }
    }
    document.addEventListener('DOMContentLoaded', function () {
      ${hideQuoted ? 'if (removeQuoted()) post({ quoted: true });' : ''}
      watchImages();
      sendHeight();
    });
    window.addEventListener('load', sendHeight);
    setTimeout(sendHeight, 250);
    setTimeout(sendHeight, 800);
    setTimeout(sendHeight, 2000);
  })();
</script>
<style>
  html, body {
    margin: 0;
    padding: 0;
    height: auto;
    min-height: 0;
    background: ${baseBg};
    color: ${baseText};
    color-scheme: ${colorScheme};
    font-family: -apple-system, Roboto, "Segoe UI", sans-serif;
    font-size: 15px;
    line-height: 1.55;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  #eb-root {
    display: flow-root;
    height: auto;
    min-height: 0;
    padding: ${rootPadding};
  }
  a { color: ${baseLink}; text-decoration: underline; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  table { max-width: 100% !important; width: auto !important; }
  pre, code { white-space: pre-wrap; font-family: monospace; font-size: 13px; }
  blockquote {
    margin: 8px 0;
    padding-left: 10px;
    border-left: 2px solid ${quoteBorder};
    color: ${quoteText};
  }
  /* Links the app made from bare addresses always look like links and take taps. The first layer wins over any
     !important rule in the email's own styles, and without a name the email cannot add to it. */
  @layer {
    a[${BARE_LINK_ATTRIBUTE}] {
      color: ${baseLink} !important;
      -webkit-text-fill-color: currentcolor !important;
      text-decoration: underline solid currentcolor auto !important;
      pointer-events: auto !important;
    }
  }
  /* A quote of earlier mail is held in its own box, so nothing in it can cover the newer text above it.
     In the first layer, these win over any !important rule in the email's own styles. */
  @layer quote {
    blockquote {
      display: block !important;
      position: relative !important;
      inset: auto !important;
      z-index: 0 !important;
      isolation: isolate !important;
      overflow-x: auto !important;
      overflow-y: hidden !important;
      margin: 8px 0 !important;
      transform: none !important;
      translate: none !important;
      rotate: none !important;
      scale: none !important;
    }
  }
</style>
</head>
<body>
<div id="eb-root">${body}</div>
${trailingOverrideStyle}
</body>
</html>`
  return { documentHtml, hadBlockedImages }
}

/**
 * The address a tapped link may open outside the app, or null. The reader hands over the link's
 * `href` as the WebView's URL parser serialized it, so only that canonical form of an `https:` or
 * `mailto:` address is accepted. (React Native's own `URL` cannot read a protocol, so the parse
 * happens in the WebView.)
 */
export function linkToOpen(href: string): string | null {
  return /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?\/[\x21-\x7e]*$/.test(href) || /^mailto:[\x21-\x7e]+$/.test(href)
    ? href
    : null
}
