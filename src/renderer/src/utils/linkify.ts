const SKIP_TAGS = new Set(['A', 'SCRIPT', 'STYLE', 'TEXTAREA', 'TITLE', 'NOSCRIPT', 'SVG'])

// Match http(s)://... or www.<domain>... (not preceded by a word char or @)
const URL_REGEX = /(?:https?:\/\/|(?<![\w@])www\.)[^\s<>"'`]+/gi
const TRAILING_PUNCT = '.,;:!?\'"`>'

// One pass over the text and one back from its end: a sender decides how long it is
export function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  // Closing brackets that have no opening one, by closing bracket
  const unmatched: Record<string, number> = { ')': 0, ']': 0, '}': 0 }
  for (const ch of raw) {
    if (ch === ')' || ch === ']' || ch === '}') unmatched[ch] += 1
    else if (ch === '(') unmatched[')'] -= 1
    else if (ch === '[') unmatched[']'] -= 1
    else if (ch === '{') unmatched['}'] -= 1
  }
  let end = raw.length
  for (; end > 0; end -= 1) {
    const last = raw[end - 1]
    if (TRAILING_PUNCT.includes(last)) continue
    if (!(last === ')' || last === ']' || last === '}') || unmatched[last] <= 0) break
    unmatched[last] -= 1
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) }
}

function stripUrlTabAndNewline(rawUrl: string): string {
  return rawUrl.replace(/[\t\n\r]+/g, '').trim()
}

export function hasUrlUserInfo(rawUrl: string): boolean {
  const trimmed = stripUrlTabAndNewline(rawUrl)
  if (!trimmed) return false
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^www\./i.test(trimmed)
      ? `https://${trimmed}`
      : null
  if (!candidate) return false
  if (/^https?:\/\/[^/?#\\]*@/i.test(candidate)) return true
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return Boolean(parsed.username || parsed.password)
  } catch {
    return false
  }
}

export function normalizeLinkHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  if (/^https?:\/\/[^/?#]*[\\@]/i.test(candidate)) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    const host = parsed.hostname
    if (!host) return null
    if (host !== 'localhost' && !/^[^.]+\..*[^.]$/.test(host)) return null
    return candidate
  } catch {
    return null
  }
}

/**
 * Validates an explicit link target (such as an HTML `<a href>` or invite URL).
 * Strips ASCII tab/CR/LF the way WHATWG URL parsing does (so mailer-wrapped hrefs still open),
 * while blocking remaining control characters, backslashes in the authority, `userinfo@host`, and
 * non-http(s) schemes and permitting single-label intranet hosts (`http://intranet/wiki`) and
 * IPv6 literals (`http://[::1]:8080/`).
 */
export function normalizeAnchorHttpHref(rawUrl: string): string | null {
  const trimmed = stripUrlTabAndNewline(rawUrl)
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  const hasHttpScheme = /^https?:\/\//i.test(trimmed)
  const candidate = hasHttpScheme ? trimmed : /^www\./i.test(trimmed) ? `https://${trimmed}` : null
  if (!candidate) return null
  if (hasUrlUserInfo(candidate) || /^https?:\/\/[^/?#]*[\\@]/i.test(candidate)) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    const host = parsed.hostname
    if (!host) return null
    if (!hasHttpScheme && !/^[^.]+\..*[^.]$/.test(host)) return null
    return candidate
  } catch {
    return null
  }
}

export function formatLinkPreviewTitle(rawUrl: string): string | null {
  const trimmed = stripUrlTabAndNewline(rawUrl)
  if (!trimmed) return null
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^www\./i.test(trimmed)
      ? `https://${trimmed}`
      : null
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.host) return null
    if (hasUrlUserInfo(candidate)) {
      return `Deceptive link (userinfo@host) — Opens ${parsed.host}`
    }
    return `Opens ${parsed.host}`
  } catch {
    return null
  }
}

function hasSkippedAncestor(node: Node, root: Node): boolean {
  let current: Node | null = node.parentNode
  while (current && current !== root) {
    if (current.nodeType === Node.ELEMENT_NODE && SKIP_TAGS.has((current as Element).tagName)) {
      return true
    }
    current = current.parentNode
  }
  return false
}

/**
 * Walks text nodes inside `root` and converts bare http(s):// and www. URLs
 * into clickable <a> elements, skipping text already inside <a> or non-content tags.
 */
export function linkifyElement(root: HTMLElement): void {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node.nodeValue
    if (!text || (!text.includes('://') && !/www\./i.test(text))) continue
    if (hasSkippedAncestor(node, root)) continue
    textNodes.push(node as Text)
  }

  for (const textNode of textNodes) {
    const text = textNode.nodeValue || ''
    URL_REGEX.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIndex = 0
    let fragment: DocumentFragment | null = null

    while ((match = URL_REGEX.exec(text)) !== null) {
      const { url, trailing } = trimTrailingUrlPunctuation(match[0])
      const href = normalizeLinkHref(url)
      if (!href) continue

      if (!fragment) fragment = doc.createDocumentFragment()
      if (match.index > lastIndex) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)))
      }

      const anchor = doc.createElement('a')
      anchor.href = href
      anchor.textContent = url
      anchor.target = '_blank'
      anchor.rel = 'noopener noreferrer'
      const previewTitle = formatLinkPreviewTitle(href)
      if (previewTitle) {
        anchor.title = previewTitle
      }
      fragment.appendChild(anchor)

      if (trailing) {
        fragment.appendChild(doc.createTextNode(trailing))
      }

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
