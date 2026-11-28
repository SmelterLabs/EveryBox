import DOMPurify from 'dompurify'

const EMAIL_ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpe?g|gif|webp);base64,|cid:|#)/i

const COMPOSER_ALLOWED_URI_REGEXP = /^(?:https?|mailto):/i

let hooksRegistered = false

function stripDangerousCss(css: string): string {
  return css
    // Remove @import rules that can fetch remote stylesheets or exfiltrate data
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    // Remove legacy/IE expression(), behavior:, -moz-binding
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/behavior\s*:/gi, 'blocked:')
    .replace(/-moz-binding\s*:/gi, 'blocked:')
    // Block javascript:/vbscript:/data:text urls in CSS url(...)
    .replace(/url\s*\(\s*(['"]?)\s*(?:javascript|vbscript|data\s*:\s*(?!image\/(?:png|jpe?g|gif|webp)))/gi, 'url($1blocked:')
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
      'math'
    ],
    FORBID_ATTR: ['srcdoc', 'formaction', 'xlink:href', 'xmlns', 'action', 'method', 'autofocus', 'autoplay'],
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
