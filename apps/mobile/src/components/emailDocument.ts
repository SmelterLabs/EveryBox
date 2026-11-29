import { decodeHtmlEntities, type EveryBoxThemeTokens } from '@everybox/shared'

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
  'align', 'alt', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'class', 'color', 'colspan', 'dir',
  'face', 'height', 'href', 'lang', 'rowspan', 'size', 'src', 'style', 'title', 'valign', 'width'
])

/**
 * Turns an email body into the complete document the reader WebView shows.
 *
 * The body goes through an allowlist tokenizer that reads the input once from start to end, so a
 * hostile message cannot stall the reader. Nothing that can navigate or fetch survives it (forms,
 * controls, meta, base, link, frames, targets, scripts), links keep only `https:` and `mailto:`
 * addresses, and remote images stay out until `allowRemoteImages`. The content policy backs this
 * up: the only script that may run is the app's own, marked with `nonce`, which must be new for
 * every document.
 */
export function buildEmailDocument(
  rawHtml: string,
  options: { allowRemoteImages: boolean; nonce: string; theme: EveryBoxThemeTokens }
): { documentHtml: string; hadBlockedImages: boolean } {
  const { allowRemoteImages, nonce, theme } = options
  const lower = rawHtml.toLowerCase()
  let body = ''
  let hadBlockedImages = false
  let i = 0
  while (i < rawHtml.length) {
    const lt = rawHtml.indexOf('<', i)
    if (lt === -1) {
      body += rawHtml.slice(i)
      break
    }
    body += rawHtml.slice(i, lt)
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
      if (name === 'style') body += `<style>${rawHtml.slice(i, contentEnd).replace(/</g, '&lt;')}</style>`
      i = contentEnd
      continue
    }
    if (!KEPT_TAGS.has(name)) continue
    if (isClosing) {
      body += `</${name}>`
      continue
    }

    let kept = ''
    let dropTag = false
    for (const [attribute, value] of attributes) {
      if (!KEPT_ATTRIBUTES.has(attribute)) continue
      if (attribute !== 'href' && attribute !== 'src') {
        kept += ` ${attribute}="${value.replace(/"/g, '&quot;')}"`
        continue
      }
      // Check the decoded address and write that same decoded address back, so the WebView
      // reads exactly what was checked.
      const url = decodeHtmlEntities(value).trim()
      const written = ` ${attribute}="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
      if (attribute === 'href') {
        if (/^(?:https:\/\/|mailto:)/i.test(url)) kept += written
      } else if (/^(?:data:image\/|cid:)/i.test(url) || (allowRemoteImages && /^https:\/\//i.test(url))) {
        kept += written
      } else {
        if (/^https:\/\//i.test(url)) hadBlockedImages = true
        dropTag = true
      }
    }
    if (!dropTag) body += `<${name}${kept}>`
  }

  const imgSrc = allowRemoteImages ? 'data: cid: https:' : 'data: cid:'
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
    document.addEventListener('DOMContentLoaded', sendHeight);
    window.addEventListener('load', sendHeight);
    setTimeout(sendHeight, 250);
    setTimeout(sendHeight, 800);
  })();
</script>
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: ${theme.textPrimary};
    font-family: -apple-system, Roboto, "Segoe UI", sans-serif;
    font-size: 15px;
    line-height: 1.55;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  a { color: ${theme.accentText}; text-decoration: underline; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  table { max-width: 100% !important; width: auto !important; }
  pre, code { white-space: pre-wrap; font-family: monospace; font-size: 13px; }
  blockquote {
    margin: 8px 0;
    padding-left: 10px;
    border-left: 2px solid ${theme.borderStrong};
    color: ${theme.textSecondary};
  }
</style>
</head>
<body>
<div id="eb-root">${body}</div>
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
