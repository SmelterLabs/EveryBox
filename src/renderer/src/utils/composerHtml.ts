import { marked } from 'marked'
import { linkifyElement } from './linkify'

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
  'UL',
  'OL',
  'LI',
  'A',
  'SPAN',
  'BLOCKQUOTE'
])

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

export function sanitizeRichHtml(rawHtml: string): string {
  if (!rawHtml) return ''
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html')
  // A web address written as plain text (typed, pasted or AI-drafted) becomes a real link, in the editor and in the sent mail
  linkifyElement(doc.body)

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return escapeHtmlText(node.textContent || '')
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'META' || tag === 'LINK') return ''
    if (tag === 'BR') return '<br>'
    if (tag === 'HR') return '<p><br></p>'
    const children = Array.from(el.childNodes).map(walk).join('')
    if (HEADING_TAGS.has(tag)) return `<p><strong>${children}</strong></p>`
    if (tag === 'TR') return `<div>${children}</div>`
    if (!ALLOWED_RICH_TAGS.has(tag)) return children
    if (tag === 'A') {
      const href = el.getAttribute('href') || ''
      const safeHref = /^(https?:|mailto:)/i.test(href) ? escapeHtmlText(href) : '#'
      return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${children}</a>`
    }
    const lower = tag === 'SPAN' ? '' : tag.toLowerCase()
    if (!lower) return children
    return `<${lower}>${children}</${lower}>`
  }

  return Array.from(doc.body.childNodes).map(walk).join('')
}

export function plainTextToRichHtml(text: string): string {
  if (!text) return ''
  const looksLikeMarkdown = /(\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\)|^[-*]\s|^\d+\.\s)/m.test(text)
  if (looksLikeMarkdown) {
    return sanitizeRichHtml(String(marked.parse(text, { breaks: true })).trim())
  }
  return sanitizeRichHtml(
    text
      .split('\n')
      .map((line) => (line.length > 0 ? `<p>${escapeHtmlText(line)}</p>` : '<p><br></p>'))
      .join('')
  )
}

export function extractPlainTextFromHtml(html: string): string {
  if (!html) return ''
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const parts: string[] = []

  const ensureNewline = (count = 1) => {
    if (parts.length === 0) return
    const joined = parts.join('')
    let trailing = 0
    for (let i = joined.length - 1; i >= 0 && joined[i] === '\n'; i--) trailing++
    if (trailing < count) {
      parts.push('\n'.repeat(count - trailing))
    }
  }

  const walk = (node: Node, listCtx?: { ordered: boolean; index: number }): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent || '').replace(/\u00a0/g, ' ')
      if (text) parts.push(text)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'META' || tag === 'LINK') return

    if (tag === 'BR') {
      parts.push('\n')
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
        parts.push(listCtx.ordered ? `${listCtx.index}. ` : '- ')
      } else {
        parts.push('- ')
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child)
      }
      ensureNewline(1)
      return
    }

    const isParagraph = tag === 'P' || tag === 'BLOCKQUOTE' || HEADING_TAGS.has(tag)
    const isLineBlock = tag === 'DIV' || tag === 'TR'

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
        parts.push('\n')
      } else {
        for (const child of Array.from(el.childNodes)) {
          walk(child)
        }
        ensureNewline(1)
      }
      return
    }

    for (const child of Array.from(el.childNodes)) {
      walk(child, listCtx)
    }
  }

  for (const child of Array.from(doc.body.childNodes)) {
    walk(child)
  }

  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}
