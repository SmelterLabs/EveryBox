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

const COMPOSER_ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i

const URI_ATTRIBUTES = ['href', 'src', 'background', 'cite', 'poster']

let hooksRegistered = false

function stripDangerousCss(css: string): string {
  return css
    // Remove @import rules that can fetch remote stylesheets or exfiltrate data
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    // Remove legacy/IE expression(), behavior:, -moz-binding
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/behavior\s*:/gi, 'blocked:')
    .replace(/-moz-binding\s*:/gi, 'blocked:')
    // Neutralize every CSS url(...) that is not a web or inline-image address
    .replace(new RegExp(String.raw`url\s*\(\s*(?!['"]?\s*${SAFE_CSS_URL})`, 'gi'), 'url(blocked:')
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
            return url.length > 0 && STRICT_EMAIL_URI_REGEXP.test(url)
          })
        if (safeParts.length > 0) {
          node.setAttribute('srcset', safeParts.join(', '))
        } else {
          node.removeAttribute('srcset')
        }
      }
      if (node.tagName === 'A') {
        node.setAttribute('rel', 'noopener noreferrer')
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

export function sanitizeEmailHtml(rawHtml: string): string {
  if (!rawHtml) return ''
  ensureHooks()
  return DOMPurify.sanitize(rawHtml, {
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
}

export function sanitizeComposerHtml(rawHtml: string): string {
  if (!rawHtml) return ''
  ensureHooks()
  return DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: [
      'p',
      'br',
      'div',
      'b',
      'strong',
      'i',
      'em',
      'u',
      'ul',
      'ol',
      'li',
      'a',
      'span',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'code',
      'pre'
    ],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: COMPOSER_ALLOWED_URI_REGEXP
  })
}
