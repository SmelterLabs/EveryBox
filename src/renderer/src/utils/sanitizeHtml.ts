import DOMPurify from 'dompurify'

// DOMPurify validates ALLOWED_URI_REGEXP against non-URI HTML layout attributes as well
// (width, height, align, valign, cellpadding, cellspacing, border, bgcolor, dir, target, etc.).
// Allow safe URI schemes plus non-scheme values (no leading "scheme:"), while enforcing the
// strict URI allowlist on actual URI-bearing attributes in afterSanitizeAttributes.
const EMAIL_ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp);base64,|cid:|#|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i

// Every URL in an email must name its scheme. A relative URL would resolve against the
// app's own file: page, so "/\server\share\x.png" becomes a network-share request and
// "/C:/..." a local file.
const STRICT_EMAIL_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp);base64,|cid:|#)/i

const SAFE_CSS_URL = String.raw`(?:https?:|cid:|data:image\/(?:png|jpe?g|gif|webp)[;,])`

const URI_ATTRIBUTES = ['href', 'src', 'background', 'cite', 'poster']

let hooksRegistered = false

// The hooks are registered once and shared by every call, so each email sanitize call sets
// whether web content is blocked here and reads back whether anything was removed.
let remotePolicy = { block: false, blocked: false }

// CSS lets any character be written as a backslash escape (`u\72l(` is `url(`), which a
// text filter cannot see. Resolve every escape first so the filters below read the same
// text the browser will.
function decodeCssEscapes(css: string): string {
  return css.replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S])|$)/gi, (_match, hex?: string, char?: string) => {
    if (hex) {
      const code = parseInt(hex, 16)
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code)
    }
    return char === undefined || /[\n\r\f]/.test(char) ? '' : char
  })
}

function stripDangerousCss(css: string): string {
  return decodeCssEscapes(css)
    // Decoding can itself produce a backslash (`\5c 72` becomes `\72`), which the browser would
    // decode again into a letter the filters below never saw. Nothing legitimate needs one here.
    .replace(/\\/g, '')
    // A comment is no token at all, so `app-region/**/:` and `:/**/host` read as one word to
    // the browser. Each comment becomes a space (an unclosed one runs to the end) before any
    // filter below; this comes after the backslash removal, which can turn `/\*` into `/*`.
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    // Remove @import rules that can fetch remote stylesheets or exfiltrate data
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    // Functions that accept a bare string as an address, bypassing the url() check below
    .replace(/(?:-webkit-)?image-set\s*\(|(?:-webkit-)?cross-fade\s*\(|\bsrc\s*\(/gi, 'blocked(')
    // Remove legacy/IE expression(), behavior:, -moz-binding
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/behavior\s*:/gi, 'blocked:')
    .replace(/-moz-binding\s*:/gi, 'blocked:')
    // Neutralize every CSS url(...) that is not a web or inline-image address
    .replace(new RegExp(String.raw`url\s*\((?!\s*['"]?\s*${SAFE_CSS_URL})`, 'gi'), 'url(blocked:')
    // Web addresses as well while remote content is blocked for this message
    .replace(/url\s*\(\s*(['"]?)\s*https?:/gi, (match, quote: string) => {
      if (!remotePolicy.block) return match
      remotePolicy.blocked = true
      return `url(${quote}blocked:`
    })
    // The message box belongs to the reader: no rule in the email may select it
    .replace(/:\s*host(?:-context)?\b/gi, ':not(*)')
    // A drag region would turn clicks on the message into window moves
    .replace(/(?:-webkit-)?app-region\s*:/gi, 'blocked:')
    // A decoded "<" must not be able to end the <style> element when this is written back
    .replace(/</g, '\\3c ')
}

function ensureHooks(): void {
  if (hooksRegistered) return
  hooksRegistered = true

  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'style' && node.textContent) {
      node.textContent = stripDangerousCss(node.textContent)
    }
  })

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node instanceof Element) {
      const styleAttr = node.getAttribute('style')
      if (styleAttr) {
        node.setAttribute('style', stripDangerousCss(styleAttr))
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

// With blockRemote, nothing in the result makes a network request when shown: web addresses
// are removed from image attributes and CSS; attached (cid:) and inline images stay.
export function sanitizeEmailHtml(
  rawHtml: string,
  { blockRemote = false } = {}
): { html: string; remoteBlocked: boolean } {
  if (!rawHtml) return { html: '', remoteBlocked: false }
  ensureHooks()
  remotePolicy = { block: blockRemote, blocked: false }
  const html = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORCE_BODY: true,
    ADD_TAGS: ['style'],
    FORBID_TAGS: [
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
    ],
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
  })
  const remoteBlocked = remotePolicy.blocked
  remotePolicy = { block: false, blocked: false }
  return { html, remoteBlocked }
}
