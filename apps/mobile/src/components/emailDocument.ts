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

function normalizeImageUrl(rawValue: string): string {
  const rawUrl = decodeHtmlEntities(rawValue).trim()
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
    while (i < len && /[\s,]/.test(raw[i])) i++
    if (i >= len) break
    start = i
    // Read URL token (stops at whitespace; trailing commas belong to candidate separator)
    while (i < len && !/\s/.test(raw[i])) i++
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
  const decoded = decodeHtmlEntities(rawValue).trim()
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
  return css.replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S])|$)/gi, (_match, hex?: string, char?: string) => {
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
  let hadBlockedImages = false
  let out = decodeCssEscapes(css)
    // Remove leftover backslashes so decoded escapes cannot re-introduce escape sequences
    .replace(/\\/g, '')
    // Strip CSS comments so `position/**/:/**/fixed` cannot split tokens
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    // Remove @import rules that can fetch remote stylesheets
    // (a space stays, so the text on both sides cannot join into a word the filters look for)
    .replace(/@import\b[^;]*(?:;|$)/gi, ' ')
    // Block CSS overlay positioning that can spoof app chrome or hijack clicks, also when the value
    // comes from a variable or function this filter cannot read. The value ends at a bracket or quote too:
    // in a feature query or a selector, what follows is the rest of the style sheet
    .replace(
      new RegExp(String.raw`(^|[^\w-])position\s*:(?!\s*(?:${SAFE_CSS_POSITION})\s*(?:[!;})]|$))[^;}){"']*`, 'gi'),
      '$1position: static'
    )
    // Neutralize legacy expression/binding and unsafe CSS functions
    .replace(/(?:-webkit-)?image-set\s*\(|(?:-webkit-)?cross-fade\s*\(|\bsrc\s*\(/gi, 'blocked(')
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/behavior\s*:/gi, 'blocked:')
    .replace(/-moz-binding\s*:/gi, 'blocked:')
    .replace(/url\s*\(\s*(['"]?)\s*/gi, 'url($1')
    // Upgrade protocol-relative CSS image URLs (`url(//cdn.example/x.png)`) to https
    .replace(/url\((['"]?)\/\//gi, 'url($1https://')
    // Neutralize CSS url(...) pointing to data:image/svg+xml or any non-allowlisted scheme
    .replace(new RegExp(String.raw`url\((['"]?)(?!['"]?${SAFE_CSS_URL})`, 'gi'), 'url($1blocked:')
  if (!allowRemoteImages) {
    out = out.replace(/url\((['"]?)https:/gi, (_match, quote: string) => {
      hadBlockedImages = true
      return `url(${quote}blocked:`
    })
  }
  // Read by the WebView, styles nested this deep end the page or stall it for minutes
  return { css: isNestedTooDeep(out) ? '' : out, hadBlockedImages }
}

// Marks the links the app itself made. No attribute of this name is kept from an email.
const BARE_LINK_ATTRIBUTE = 'data-eb-link'

/**
 * Puts bare web addresses in a run of text between two tags into links. The addresses are read from
 * the decoded text; the text itself is written back exactly as it came, so only the tags are new.
 */
function linkifyHtmlText(raw: string): string {
  // Where each reference ends in the decoded text, and how much longer the raw text is up to there
  const references: Array<{ end: number; shift: number }> = []
  let text = ''
  let copied = 0
  let decoded = ''
  // Every name HTML knows, with or without its semicolon, just as the WebView will read the text
  const decoder = new EntityDecoder(htmlDecodeTree, (codePoint) => {
    decoded += String.fromCodePoint(codePoint)
  })
  for (let at = raw.indexOf('&'); at !== -1; at = raw.indexOf('&', Math.max(copied, at + 1))) {
    decoded = ''
    decoder.startEntity(DecodingMode.Legacy)
    const written = decoder.write(raw, at + 1)
    const length = written < 0 ? decoder.end() : written
    if (length === 0) continue
    text += raw.slice(copied, at) + decoded
    copied = at + length
    references.push({ end: text.length, shift: copied - text.length })
  }
  text += raw.slice(copied)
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
  return out + raw.slice(done)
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
  }
): { documentHtml: string; hadBlockedImages: boolean } {
  const { allowRemoteImages, nonce, theme, forceLightCanvas = false } = options
  const useLightCanvas = forceLightCanvas || !theme.isDark
  const useDarkNormalization = theme.isDark && !forceLightCanvas
  // Only ASCII letters matter to HTML, and full lower-casing can change the length ("İ" becomes two
  // characters), which would shift every position taken from this copy
  const lower = rawHtml.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  let body = ''
  let hadBlockedImages = false
  let i = 0
  let insideLink = false
  const keepText = (text: string): void => {
    body += insideLink ? text : linkifyHtmlText(text)
  }
  while (i < rawHtml.length) {
    const lt = rawHtml.indexOf('<', i)
    if (lt === -1) {
      keepText(rawHtml.slice(i))
      break
    }
    keepText(rawHtml.slice(i, lt))
    i = lt + 1
    const isClosing = rawHtml[i] === '/'
    const nameStart = isClosing ? i + 1 : i
    if (!/[a-z]/.test(lower[nameStart] ?? '')) {
      if (lower.startsWith('!--', i)) {
        const end = rawHtml.indexOf('-->', i + 3)
        i = end === -1 ? rawHtml.length : end + 3
      } else if (isClosing || rawHtml[i] === '!' || rawHtml[i] === '?') {
        const end = rawHtml.indexOf('>', i)
        i = end === -1 ? rawHtml.length : end + 1
      } else {
        body += '&lt;'
      }
      continue
    }
    let j = nameStart
    while (j < rawHtml.length && /[a-z0-9-]/.test(lower[j])) j++
    const name = lower.slice(nameStart, j)

    const attributes: Array<[string, string]> = []
    let closed = false
    while (j < rawHtml.length) {
      if (rawHtml[j] === '>') {
        closed = true
        j++
        break
      }
      if (rawHtml[j] === '/' || /\s/.test(rawHtml[j])) {
        j++
        continue
      }
      const attributeStart = j++
      while (j < rawHtml.length && !/[\s/>=]/.test(rawHtml[j])) j++
      const attribute = lower.slice(attributeStart, j)
      while (j < rawHtml.length && /\s/.test(rawHtml[j])) j++
      let value = ''
      if (rawHtml[j] === '=') {
        j++
        while (j < rawHtml.length && /\s/.test(rawHtml[j])) j++
        const quote = rawHtml[j]
        if (quote === '"' || quote === "'") {
          const end = rawHtml.indexOf(quote, j + 1)
          if (end === -1) {
            j = rawHtml.length
            break
          }
          value = rawHtml.slice(j + 1, end)
          j = end + 1
        } else {
          const valueStart = j
          while (j < rawHtml.length && !/[\s>]/.test(rawHtml[j])) j++
          value = rawHtml.slice(valueStart, j)
        }
      }
      attributes.push([attribute, value])
    }
    i = j
    // A tag cut off by the end of the message is dropped with whatever it swallowed.
    if (!closed) break

    if (!isClosing && (DROPPED_WITH_CONTENT.has(name) || name === 'style')) {
      const end = lower.indexOf(`</${name}`, i)
      const contentEnd = end === -1 ? rawHtml.length : end
      if (name === 'style') {
        const sanitized = sanitizeEmailCss(rawHtml.slice(i, contentEnd), allowRemoteImages)
        if (sanitized.hadBlockedImages) hadBlockedImages = true
        const safeCss = sanitized.css.replace(/</g, '\\3c ')
        body += `<style>${safeCss}</style>`
      }
      i = contentEnd
      continue
    }
    if (!KEPT_TAGS.has(name)) continue
    if (isClosing) {
      body += `</${name}>`
      if (name === 'a') insideLink = false
      continue
    }

    // Also when the tag itself is dropped below: its text was a link's label, not a bare address
    if (name === 'a') insideLink = true
    let kept = ''
    let dropTag = false
    for (const [attribute, value] of attributes) {
      if (!KEPT_ATTRIBUTES.has(attribute)) continue
      if (attribute === 'style') {
        const sanitized = sanitizeEmailCss(decodeHtmlEntities(value), allowRemoteImages)
        if (sanitized.hadBlockedImages) hadBlockedImages = true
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
        kept += ` ${attribute}="${value.replace(/"/g, '&quot;')}"`
        continue
      }
      // Check the decoded address and write that same decoded address back, so the WebView
      // reads exactly what was checked.
      const url = attribute === 'href' ? decodeHtmlEntities(value).trim() : normalizeImageUrl(value)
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
    if (!dropTag) body += `<${name}${kept}>`
  }

  const imgSrc = allowRemoteImages ? 'data: cid: https:' : 'data: cid:'
  const baseBg = forceLightCanvas ? '#FFFFFF' : 'transparent'
  const baseText = forceLightCanvas ? '#111827' : theme.textPrimary
  const baseLink = forceLightCanvas ? '#1D4ED8' : theme.accentText
  const quoteBorder = forceLightCanvas ? '#D1D5DB' : theme.borderStrong
  const quoteText = forceLightCanvas ? '#4B5563' : theme.textSecondary
  const rootPadding = forceLightCanvas ? '12px' : '0'
  const colorScheme = useLightCanvas ? 'light' : 'dark'

  const darkModeOverrideStyle = useDarkNormalization
    ? `<style>
  html, body {
    background: transparent !important;
    color: ${theme.textPrimary} !important;
  }
  #eb-root {
    color: ${theme.textPrimary};
  }
  #eb-root [bgcolor="#ffffff" i],
  #eb-root [bgcolor="#fff" i],
  #eb-root [bgcolor="white" i],
  #eb-root [bgcolor="#fefefe" i],
  #eb-root [bgcolor="#fdfdfd" i],
  #eb-root [bgcolor="#fcfcfc" i],
  #eb-root [bgcolor="#fafafa" i],
  #eb-root [bgcolor="#f9f9f9" i],
  #eb-root [bgcolor="#f8f9fa" i],
  #eb-root [bgcolor="#f7f7f7" i],
  #eb-root [bgcolor="#f5f5f5" i],
  #eb-root [bgcolor="#f4f4f4" i],
  #eb-root [bgcolor="#f2f2f2" i],
  #eb-root [bgcolor="#f0f0f0" i],
  #eb-root [bgcolor="#eeeeee" i],
  #eb-root [bgcolor="#eee" i],
  #eb-root [style*="background:#fff" i],
  #eb-root [style*="background: #fff" i],
  #eb-root [style*="background:white" i],
  #eb-root [style*="background: white" i],
  #eb-root [style*="background-color:#fff" i],
  #eb-root [style*="background-color: #fff" i],
  #eb-root [style*="background-color:white" i],
  #eb-root [style*="background-color: white" i],
  #eb-root [style*="background-color:rgb(255" i],
  #eb-root [style*="background-color: rgb(255" i],
  #eb-root [style*="background-color:rgb(250" i],
  #eb-root [style*="background-color: rgb(250" i],
  #eb-root [style*="background-color:rgb(24" i],
  #eb-root [style*="background-color: rgb(24" i],
  #eb-root [style*="background-color:#f" i],
  #eb-root [style*="background-color: #f" i] {
    background-color: ${theme.bgElevated} !important;
    color: ${theme.textPrimary} !important;
  }
  #eb-root [style*="color:#000" i],
  #eb-root [style*="color: #000" i],
  #eb-root [style*="color:#111" i],
  #eb-root [style*="color: #111" i],
  #eb-root [style*="color:#1a" i],
  #eb-root [style*="color: #1a" i],
  #eb-root [style*="color:#222" i],
  #eb-root [style*="color: #222" i],
  #eb-root [style*="color:#212" i],
  #eb-root [style*="color: #212" i],
  #eb-root [style*="color:#333" i],
  #eb-root [style*="color: #333" i],
  #eb-root [style*="color:#444" i],
  #eb-root [style*="color: #444" i],
  #eb-root [style*="color:black" i],
  #eb-root [style*="color: black" i],
  #eb-root [style*="color:rgb(0," i],
  #eb-root [style*="color: rgb(0," i],
  #eb-root [style*="color:rgb(1" i],
  #eb-root [style*="color: rgb(1" i],
  #eb-root [style*="color:rgb(2" i],
  #eb-root [style*="color: rgb(2" i],
  #eb-root [style*="color:rgb(3" i],
  #eb-root [style*="color: rgb(3" i],
  #eb-root [style*="color:rgb(4" i],
  #eb-root [style*="color: rgb(4" i],
  #eb-root [style*="color:rgb(5" i],
  #eb-root [style*="color: rgb(5" i],
  #eb-root font[color="#000000" i],
  #eb-root font[color="#000" i],
  #eb-root font[color="black" i],
  #eb-root font[color="#111111" i],
  #eb-root font[color="#222222" i],
  #eb-root font[color="#333333" i],
  #eb-root font[color="#444444" i] {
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
    : ''

  const documentHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src data:; form-action 'none'; base-uri 'none'" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=2.0" />
<script nonce="${nonce}">
  (function () {
    function post(message) {
      window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(message));
    }
    function sendHeight() {
      var root = document.getElementById('eb-root');
      post({ height: Math.max(root ? root.scrollHeight : 0, document.body ? document.body.scrollHeight : 0, 60) });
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
    background: ${baseBg};
    color: ${baseText};
    color-scheme: ${colorScheme};
    font-family: -apple-system, Roboto, "Segoe UI", sans-serif;
    font-size: 15px;
    line-height: 1.55;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  #eb-root { padding: ${rootPadding}; }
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
${darkModeOverrideStyle}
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
