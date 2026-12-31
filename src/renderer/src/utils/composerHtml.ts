import { marked } from 'marked'
import { linkifyElement } from './linkify'
import { isNestedTooDeep } from '../../../../packages/shared/src/css-nesting'
import { parseHtml } from './parseHtml'
import { sanitizeQuotedHtml } from './sanitizeHtml'
import type { Account, AppSettings } from '../../../shared/types'

export function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const ALLOWED_RICH_TAGS = new Set([
  'P',
  'BR',
  'DIV',
  'B',
  'STRONG',
  'I',
  'EM',
  'U',
  'S',
  'STRIKE',
  'DEL',
  'SUB',
  'SUP',
  'UL',
  'OL',
  'LI',
  'A',
  'SPAN',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'IMG',
  'PRE',
  'CODE',
  'HR'
])

const DROP_SUBTREE_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'META',
  'LINK',
  'TITLE',
  'HEAD',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'FORM',
  'INPUT',
  'BUTTON',
  'TEXTAREA',
  'SELECT',
  'SVG',
  'NOSCRIPT',
  'NOEMBED'
])

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

const SAFE_STYLE_PROPERTIES = new Set([
  'font-weight',
  'font-style',
  'text-decoration',
  'text-decoration-line',
  'color',
  'background-color',
  'font-size',
  'font-family',
  'text-align',
  'line-height',
  'vertical-align',
  'white-space',
  'border',
  'border-top',
  'border-bottom',
  'border-left',
  'border-right',
  'border-collapse',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-top',
  'margin-bottom',
  'margin-left',
  'width',
  'max-width'
])

const STYLE_ALLOWED_TAGS = new Set([
  'SPAN',
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'LI',
  'UL',
  'OL',
  'A',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'IMG',
  'PRE',
  'CODE'
])

const EMAIL_SKIP_TAGS = new Set(['A', 'CODE', 'PRE', 'SCRIPT', 'STYLE', 'TEXTAREA', 'TITLE', 'NOSCRIPT', 'SVG'])
const EMAIL_REGEX = /(?<![\w.%+-])([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?![\w.-])/g

const SAFE_HREF_REGEX = /^(?:https?:|mailto:|tel:|#)/i
const SAFE_IMG_SRC_REGEX = /^(?:https?:|data:image\/(?:png|jpe?g|gif|webp);base64,|cid:)/i

const WEB_ADDRESS_REGEX = /^https?:/i

export function sanitizeInlineStyle(rawStyle: string | null): string {
  if (!rawStyle) return ''
  // Strip comments and reject backslash escapes
  const cleaned = rawStyle.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replace(/\\/g, '')
  const out: string[] = []

  for (const decl of cleaned.split(';')) {
    const colonIdx = decl.indexOf(':')
    if (colonIdx === -1) continue
    const prop = decl.slice(0, colonIdx).trim().toLowerCase()
    const val = decl.slice(colonIdx + 1).trim()
    if (!prop || !val || !SAFE_STYLE_PROPERTIES.has(prop)) continue
    if (/(?:url\s*\(|expression\s*\(|javascript:|vbscript:|behavior|-moz-binding|@import|var\s*\()/i.test(val)) {
      continue
    }
    if (prop.startsWith('margin') && val.includes('-')) continue
    if (/[<>"]/.test(val) || isNestedTooDeep(val)) continue
    out.push(`${prop}:${val}`)
  }

  return out.join(';')
}

function linkifyEmails(root: HTMLElement): void {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  const hasSkippedAncestor = (node: Node): boolean => {
    let cur: Node | null = node.parentNode
    while (cur && cur !== root) {
      if (cur.nodeType === Node.ELEMENT_NODE && EMAIL_SKIP_TAGS.has((cur as Element).tagName.toUpperCase())) {
        return true
      }
      cur = cur.parentNode
    }
    return false
  }

  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node.nodeValue
    if (!text || !text.includes('@')) continue
    if (hasSkippedAncestor(node)) continue
    textNodes.push(node as Text)
  }

  for (const textNode of textNodes) {
    const text = textNode.nodeValue || ''
    EMAIL_REGEX.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIndex = 0
    let fragment: DocumentFragment | null = null

    while ((match = EMAIL_REGEX.exec(text)) !== null) {
      const email = match[1]
      if (!fragment) fragment = doc.createDocumentFragment()
      if (match.index > lastIndex) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)))
      }
      const anchor = doc.createElement('a')
      anchor.href = `mailto:${email}`
      anchor.textContent = email
      fragment.appendChild(anchor)
      lastIndex = match.index + match[0].length
    }

    if (fragment) {
      if (lastIndex < text.length) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex)))
      }
      textNode.parentNode?.replaceChild(fragment, textNode)
    }
  }
}

/** With webImages off, only attached and inline images stay */
export function sanitizeRichHtml(rawHtml: string, { webImages = true } = {}): string {
  if (!rawHtml) return ''
  const doc = parseHtml(rawHtml)
  // Auto-link bare URLs and email addresses in text nodes
  linkifyElement(doc.body)
  linkifyEmails(doc.body)

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return escapeHtmlText(node.textContent || '')
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (DROP_SUBTREE_TAGS.has(tag)) return ''
    if (tag === 'BR') return '<br>'
    if (tag === 'HR') return '<hr>'

    if (tag === 'IMG') {
      const src = (el.getAttribute('src') || '').trim()
      if (!src || !SAFE_IMG_SRC_REGEX.test(src) || (!webImages && WEB_ADDRESS_REGEX.test(src))) return ''
      const attrs: string[] = [`src="${escapeHtmlText(src)}"`]
      const alt = el.getAttribute('alt')
      if (alt !== null) attrs.push(`alt="${escapeHtmlText(alt)}"`)
      const width = el.getAttribute('width')?.trim()
      if (width && /^\d+(?:px|%)?$/.test(width)) attrs.push(`width="${escapeHtmlText(width)}"`)
      const height = el.getAttribute('height')?.trim()
      if (height && /^\d+(?:px|%)?$/.test(height)) attrs.push(`height="${escapeHtmlText(height)}"`)
      const style = sanitizeInlineStyle(el.getAttribute('style'))
      if (style) attrs.push(`style="${escapeHtmlText(style)}"`)
      return `<img ${attrs.join(' ')}>`
    }

    const children = Array.from(el.childNodes).map(walk).join('')
    if (!ALLOWED_RICH_TAGS.has(tag)) return children

    const safeStyle = STYLE_ALLOWED_TAGS.has(tag) ? sanitizeInlineStyle(el.getAttribute('style')) : ''

    if (tag === 'A') {
      const href = (el.getAttribute('href') || '').trim()
      const safeHref = SAFE_HREF_REGEX.test(href) ? escapeHtmlText(href) : '#'
      const attrs: string[] = [`href="${safeHref}"`]
      if (/^https?:/i.test(href)) {
        attrs.push('target="_blank"', 'rel="noopener noreferrer"')
      }
      if (safeStyle) attrs.push(`style="${escapeHtmlText(safeStyle)}"`)
      return `<a ${attrs.join(' ')}>${children}</a>`
    }

    if (tag === 'SPAN') {
      if (!safeStyle) return children
      return `<span style="${escapeHtmlText(safeStyle)}">${children}</span>`
    }

    const lower = tag.toLowerCase()
    const attrs: string[] = []
    if (tag === 'TD' || tag === 'TH') {
      const colspan = el.getAttribute('colspan')?.trim()
      if (colspan && /^[1-9]\d{0,2}$/.test(colspan)) attrs.push(`colspan="${colspan}"`)
      const rowspan = el.getAttribute('rowspan')?.trim()
      if (rowspan && /^[1-9]\d{0,2}$/.test(rowspan)) attrs.push(`rowspan="${rowspan}"`)
    }
    if (safeStyle) attrs.push(`style="${escapeHtmlText(safeStyle)}"`)
    const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
    return `<${lower}${attrStr}>${children}</${lower}>`
  }

  return Array.from(doc.body.childNodes).map(walk).join('')
}

/** The attribute that holds the address of a web image which the editor does not load */
const HELD_IMAGE_ATTR = 'data-held-src'
export const HELD_IMAGE_SELECTOR = `img[${HELD_IMAGE_ATTR}]`

// Web images the person put into a message or asked to see, until the app closes
const wantedImages = new Set<string>()

/**
 * What the editor shows for a message while remote images are blocked. A draft can quote someone
 * else's mail, and showing its images would tell them it is being answered. Their addresses are
 * put aside, except for images the person wanted.
 */
export function holdWebImages(html: string): string {
  if (!html || !/<img\b/i.test(html)) return html
  const { body } = parseHtml(html)
  body.querySelectorAll('img[src]').forEach((img) => {
    const src = img.getAttribute('src')!
    if (!WEB_ADDRESS_REGEX.test(src) || wantedImages.has(src)) return
    img.setAttribute(HELD_IMAGE_ATTR, src)
    img.removeAttribute('src')
  })
  return body.innerHTML
}

/** The message as it is saved and sent, from what the editor shows */
export function releaseWebImages(html: string): string {
  if (!html.includes(HELD_IMAGE_ATTR)) return html
  const { body } = parseHtml(html)
  body.querySelectorAll(HELD_IMAGE_SELECTOR).forEach((img) => {
    img.setAttribute('src', img.getAttribute(HELD_IMAGE_ATTR)!)
    img.removeAttribute(HELD_IMAGE_ATTR)
  })
  return body.innerHTML
}

/** Loads the images that were put aside in an editor */
export function loadHeldImages(editor: HTMLElement): void {
  editor.querySelectorAll(HELD_IMAGE_SELECTOR).forEach((img) => {
    const src = img.getAttribute(HELD_IMAGE_ATTR)!
    wantedImages.add(src)
    img.removeAttribute(HELD_IMAGE_ATTR)
    img.setAttribute('src', src)
  })
}

/** Pasted or dropped HTML. Its images are the person's choice, unless they were put aside before. */
export function sanitizeInsertedHtml(html: string): string {
  const cleaned = sanitizeRichHtml(html)
  if (/<img\b/i.test(cleaned)) {
    const { body } = parseHtml(cleaned)
    body.querySelectorAll('img[src]').forEach((img) => wantedImages.add(img.getAttribute('src')!))
  }
  return html.includes(HELD_IMAGE_ATTR) ? sanitizeRichHtml(releaseWebImages(html)) : cleaned
}

/** Pass webImages: false for text a model wrote: mail it read could have it load an address that carries what it knows */
const MAX_MARKDOWN_CHARS = 20_000

export function plainTextToRichHtml(text: string, options: { webImages?: boolean } = {}): string {
  if (!text) return ''
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/^([ \t]*)•[ \t]+/gm, '$1- ')

  // Longer than any draft, text shows as it is: reading marks that never close takes ever longer. The lengths in
  // the pattern are limited for the same reason.
  const looksLikeMarkdown =
    normalized.length <= MAX_MARKDOWN_CHARS &&
    /(\*\*[^*\n]+\*\*|(?<!\*)\*[^*\s\n][^*\n]*\*|\[[^\]]{1,1000}\]\([^)]{1,4000}\)|^[ \t]*[-*]\s+|^[ \t]*\d+\.\s+|^[ \t]*#{1,6}\s+|^[ \t]*>\s+|`[^`\n]+`)/m.test(
      normalized
    )

  if (looksLikeMarkdown) {
    return sanitizeRichHtml(String(marked.parse(normalized, { breaks: true, gfm: true })).trim(), options)
  }

  // Convert plain text paragraphs (separated by blank lines) and single line breaks (<br>)
  const blocks: string[] = []
  const lines = normalized.split('\n')
  let paraLines: string[] = []
  let blankRun = 0

  const flushParagraph = () => {
    if (paraLines.length > 0) {
      blocks.push(`<p>${paraLines.map((l) => escapeHtmlText(l)).join('<br>')}</p>`)
      paraLines = []
    }
  }

  for (const line of lines) {
    if (line.length === 0) {
      flushParagraph()
      blankRun += 1
      // First blank line separates paragraphs; additional consecutive blank lines render as explicit spacers
      if (blankRun >= 2) {
        blocks.push('<p><br></p>')
      }
    } else {
      blankRun = 0
      paraLines.push(line)
    }
  }
  flushParagraph()

  if (blocks.length === 0 && blankRun > 0) {
    return '<p><br></p>'
  }

  return sanitizeRichHtml(blocks.join(''))
}

export function extractPlainTextFromHtml(html: string): string {
  if (!html) return ''
  const doc = parseHtml(html)
  const parts: string[] = []
  // Line breaks at the end of what was written so far
  let trailing = 0
  const write = (text: string): void => {
    parts.push(text)
    let end = text.length
    while (end > 0 && text[end - 1] === '\n') end -= 1
    trailing = text.length - end + (end === 0 ? trailing : 0)
  }

  const ensureNewline = (count = 1) => {
    if (parts.length > 0 && trailing < count) write('\n'.repeat(count - trailing))
  }

  const walk = (
    node: Node,
    listCtx?: { ordered: boolean; index: number },
    rowCtx?: { cellIndex: number }
  ): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent || '').replace(/\u00a0/g, ' ')
      if (text) write(text)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (DROP_SUBTREE_TAGS.has(tag)) return

    if (tag === 'BR') {
      write('\n')
      return
    }

    if (tag === 'HR') {
      ensureNewline(2)
      return
    }

    if (tag === 'UL' || tag === 'OL') {
      ensureNewline(1)
      const ctx = { ordered: tag === 'OL', index: 0 }
      for (const child of Array.from(el.childNodes)) {
        walk(child, ctx)
      }
      ensureNewline(2)
      return
    }

    if (tag === 'LI') {
      ensureNewline(1)
      if (listCtx) {
        listCtx.index += 1
        write(listCtx.ordered ? `${listCtx.index}. ` : '- ')
      } else {
        write('- ')
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child)
      }
      ensureNewline(1)
      return
    }

    if (tag === 'TR') {
      ensureNewline(1)
      const trCtx = { cellIndex: 0 }
      for (const child of Array.from(el.childNodes)) {
        walk(child, undefined, trCtx)
      }
      ensureNewline(1)
      return
    }

    if (tag === 'TD' || tag === 'TH') {
      if (rowCtx) {
        if (rowCtx.cellIndex > 0) {
          write('\t')
        }
        rowCtx.cellIndex += 1
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child)
      }
      return
    }

    const isParagraph = tag === 'P' || tag === 'BLOCKQUOTE' || tag === 'PRE' || HEADING_TAGS.has(tag)
    const isLineBlock = tag === 'DIV'

    if (isParagraph) {
      ensureNewline(2)
      // An empty <p><br></p> represents a single blank line, not an extra break on top
      const isOnlyBr =
        el.childNodes.length === 1 &&
        el.firstChild?.nodeType === Node.ELEMENT_NODE &&
        (el.firstChild as HTMLElement).tagName.toUpperCase() === 'BR'
      if (!isOnlyBr) {
        for (const child of Array.from(el.childNodes)) {
          walk(child)
        }
      }
      ensureNewline(2)
      return
    }

    if (isLineBlock) {
      ensureNewline(1)
      const isOnlyBr =
        el.childNodes.length === 1 &&
        el.firstChild?.nodeType === Node.ELEMENT_NODE &&
        (el.firstChild as HTMLElement).tagName.toUpperCase() === 'BR'
      if (isOnlyBr) {
        write('\n')
      } else {
        for (const child of Array.from(el.childNodes)) {
          walk(child)
        }
        ensureNewline(1)
      }
      return
    }

    for (const child of Array.from(el.childNodes)) {
      walk(child, listCtx, rowCtx)
    }
  }

  for (const child of Array.from(doc.body.childNodes)) {
    walk(child)
  }

  return parts
    .join('')
    .replace(/(?<! ) +\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

export function isAccountSignatureEnabled(
  account: Pick<Account, 'id' | 'signatureHtml'> | undefined | null,
  settings: AppSettings | null | undefined
): boolean {
  if (!account || !account.signatureHtml?.trim()) return false
  const map = settings?.signatureEnabledByAccount
  if (map && typeof map[account.id] === 'boolean') {
    return map[account.id]
  }
  return true
}

export function formatSignatureHtml(signatureHtml: string): string {
  const clean = sanitizeRichHtml(signatureHtml).trim()
  if (!clean) return ''
  return `<div data-everybox-signature="true" style="margin-top:16px;">${clean}</div>`
}

export function formatSignaturePlainText(signatureHtml: string): string {
  const text = extractPlainTextFromHtml(signatureHtml).trim()
  return text ? `\n\n${text}` : ''
}

// The quote is the containing block, clip and stacking context for everything quoted, so in
// the recipient's client nothing in it can cover the reply above. Wide content still scrolls.
const QUOTE_BLOCK_STYLE = 'position:relative;z-index:0;isolation:isolate;overflow-x:auto;overflow-y:hidden;'

const TRUSTED_QUOTED_HTML_BRAND = Symbol('everybox.trustedQuotedHtml')

export interface TrustedQuotedHtml {
  readonly [TRUSTED_QUOTED_HTML_BRAND]: true
  readonly html: string
}

/**
 * Internal helper: brands HTML whose quoted body has already passed through `sanitizeQuotedHtml`
 * (and whose surrounding wrapper markup is static/escaped) so `composeOutgoingEmail` does not
 * re-run `sanitizeQuotedHtml` on the same multi-megabyte quote. Never pass raw/external strings.
 */
export function createTrustedQuotedHtml(html: string): TrustedQuotedHtml {
  return { [TRUSTED_QUOTED_HTML_BRAND]: true, html }
}

export function isTrustedQuotedHtml(value: unknown): value is TrustedQuotedHtml {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<TrustedQuotedHtml>)[TRUSTED_QUOTED_HTML_BRAND] === true &&
    typeof (value as Partial<TrustedQuotedHtml>).html === 'string'
  )
}

/** The one way a quote gets into outgoing mail, wherever it came from: a new reply or a reopened draft */
function wrapQuotedReplyHtml(quotedHtml: string | TrustedQuotedHtml): string {
  const clean = isTrustedQuotedHtml(quotedHtml)
    ? quotedHtml.html.trim()
    : sanitizeQuotedHtml(quotedHtml).trim()
  return clean ? `<div data-everybox-quote="true" style="${QUOTE_BLOCK_STYLE}">${clean}</div>` : ''
}

function isEmptySpacerNode(node: Node | null): boolean {
  if (!node) return false
  if (node.nodeType === Node.TEXT_NODE) {
    return !(node.textContent || '').trim()
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return false
  const el = node as HTMLElement
  const tag = el.tagName.toUpperCase()
  if (tag === 'BR') return true
  if (tag === 'P' || tag === 'DIV') {
    const text = (el.textContent || '').replace(/\u00a0/g, '').trim()
    if (text.length > 0) return false
    return !el.querySelector('img, table, hr')
  }
  return false
}

export interface SplitDraftResult {
  bodyHtml: string
  signatureHtml: string
  quotedHtml: string
}

/**
 * Separates a saved/remote draft's HTML into its editable prose body,
 * signature block, and quoted reply block so reopening a draft never flattens
 * quotes or duplicates signatures on re-save/send.
 */
export function splitDraftHtml(rawHtml: string): SplitDraftResult {
  if (!rawHtml) return { bodyHtml: '', signatureHtml: '', quotedHtml: '' }
  const doc = parseHtml(rawHtml)

  let signatureHtml = ''
  let quotedHtml = ''

  const sigEls = Array.from(doc.body.querySelectorAll('[data-everybox-signature]'))
  for (const sigEl of sigEls) {
    if (!signatureHtml) {
      signatureHtml = sanitizeRichHtml(sigEl.innerHTML).trim()
    }
    while (isEmptySpacerNode(sigEl.previousSibling)) {
      sigEl.previousSibling?.parentNode?.removeChild(sigEl.previousSibling)
    }
    sigEl.remove()
  }

  const quoteEl =
    doc.body.querySelector('[data-everybox-quote]') ||
    doc.body.querySelector('.gmail_quote') ||
    doc.body.querySelector('#divRplyFwdMsg')

  if (quoteEl) {
    if (quoteEl.hasAttribute('data-everybox-quote')) {
      quotedHtml = quoteEl.innerHTML.trim()
    } else {
      quotedHtml = quoteEl.outerHTML.trim()
    }
    while (isEmptySpacerNode(quoteEl.previousSibling)) {
      quoteEl.previousSibling?.parentNode?.removeChild(quoteEl.previousSibling)
    }
    quoteEl.remove()
  }

  // Trim trailing empty spacer nodes left behind after removing signature/quote
  if (signatureHtml || quotedHtml) {
    while (isEmptySpacerNode(doc.body.lastChild)) {
      doc.body.lastChild?.parentNode?.removeChild(doc.body.lastChild)
    }
  }

  const bodyHtml = sanitizeRichHtml(doc.body.innerHTML).trim()
  return { bodyHtml, signatureHtml, quotedHtml }
}

export interface ComposeOutgoingEmailOptions {
  bodyHtml?: string
  bodyText?: string
  signatureHtml?: string
  signatureEnabled?: boolean
  quotedHtml?: string | TrustedQuotedHtml
  quotedText?: string
  includeQuoted?: boolean
}

export function composeOutgoingEmail(opts: ComposeOutgoingEmailOptions): {
  bodyHtml: string
  bodyText: string
} {
  const contentHtml = opts.bodyHtml?.trim()
    ? sanitizeRichHtml(opts.bodyHtml)
    : plainTextToRichHtml(opts.bodyText || '')
  const baseText =
    opts.bodyText !== undefined ? opts.bodyText : extractPlainTextFromHtml(contentHtml)

  const sigHtml =
    opts.signatureEnabled && opts.signatureHtml?.trim()
      ? formatSignatureHtml(opts.signatureHtml)
      : ''
  const sigText =
    opts.signatureEnabled && opts.signatureHtml?.trim()
      ? formatSignaturePlainText(opts.signatureHtml)
      : ''

  const includeQuoted = opts.includeQuoted !== false
  const rawQuotedHtml = opts.quotedHtml
  const hasQuotedHtml = isTrustedQuotedHtml(rawQuotedHtml)
    ? rawQuotedHtml.html.trim().length > 0
    : Boolean(rawQuotedHtml?.trim())
  const quotedHtml =
    includeQuoted && rawQuotedHtml && hasQuotedHtml ? wrapQuotedReplyHtml(rawQuotedHtml) : ''
  const quotedText = includeQuoted && opts.quotedText ? opts.quotedText : ''

  const finalText =
    sigText && !baseText.trimEnd().endsWith(sigText.trim())
      ? `${baseText}${sigText}${quotedText}`
      : `${baseText}${quotedText}`

  return {
    bodyHtml: `${contentHtml}${sigHtml}${quotedHtml}`,
    bodyText: finalText
  }
}

const EMPTY_BODY_IGNORE_SELECTOR =
  '[data-everybox-signature], [data-everybox-quote], .gmail_quote, #divRplyFwdMsg, blockquote'

function stripInvisibleWhitespace(text: string): string {
  return text.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff]+/g, '')
}

/**
 * Returns true when a message has no user-written text of its own.
 * Signatures and quoted replies alone count as empty.
 */
export function isComposerBodyEmpty(bodyHtml?: string | null, bodyText?: string | null): boolean {
  const rawHtml = (bodyHtml || '').trim()
  if (rawHtml) {
    const doc = parseHtml(rawHtml)
    for (const el of Array.from(doc.body.querySelectorAll(EMPTY_BODY_IGNORE_SELECTOR))) {
      el.remove()
    }
    const stripped = extractPlainTextFromHtml(doc.body.innerHTML)
    return stripInvisibleWhitespace(stripped).length === 0
  }
  return stripInvisibleWhitespace(bodyText || '').length === 0
}
