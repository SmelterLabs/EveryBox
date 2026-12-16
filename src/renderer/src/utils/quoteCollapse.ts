const ON_WROTE_RE = /^on\s+[\s\S]{4,300}\bwrote:\s*$/i
const ORIGINAL_MSG_RE = /^-{2,}\s*(?:original message|forwarded message)\s*-{2,}$/i
const FROM_HEADER_RE = /\bfrom:\s*.+/i
const SENT_OR_DATE_RE = /\b(?:sent|date):\s*.+/i
const TO_OR_SUBJECT_RE = /\b(?:to|subject):\s*.+/i

const SKIP_TEXT_PARENTS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'TITLE'])

/**
 * Returns true if `root` contains visible content (non-whitespace text or an image)
 * strictly before `target` in document order. Prevents collapsing the entire email
 * when a message starts immediately with a blockquote.
 */
function hasVisibleContentBefore(root: HTMLElement, target: Node): boolean {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let current: Node | null
  while ((current = walker.nextNode())) {
    if (current === target) return false
    if (current.nodeType === Node.ELEMENT_NODE) {
      const el = current as Element
      if (el.tagName === 'IMG') return true
    } else if (current.nodeType === Node.TEXT_NODE) {
      const parentTag = current.parentElement?.tagName
      if (parentTag && SKIP_TEXT_PARENTS.has(parentTag)) continue
      if (current.nodeValue && current.nodeValue.trim().length > 0) return true
    }
  }
  return false
}

/**
 * Returns true if there is meaningful visible content after `lastNode` within `root`.
 */
function hasSignificantContentAfter(root: HTMLElement, lastNode: Node): boolean {
  let cursor: Node | null = lastNode
  while (cursor && cursor !== root) {
    let sibling = cursor.nextSibling
    while (sibling) {
      const text = (sibling.textContent || '').trim()
      if (text.length > 0) return true
      if (sibling instanceof Element && sibling.querySelector('img')) return true
      sibling = sibling.nextSibling
    }
    cursor = cursor.parentNode
  }
  return false
}

function isAttributionElement(el: Element | null): boolean {
  if (!el) return false
  if (el.classList.contains('gmail_attr') || el.classList.contains('moz-cite-prefix')) return true
  const text = (el.textContent || '').trim()
  if (!text || text.length > 400) return false
  return ON_WROTE_RE.test(text) || ORIGINAL_MSG_RE.test(text)
}

function getElementTextWithBreaks(el: Element): string {
  let out = ''
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = (node as Element).tagName
      if (tag === 'BR' || tag === 'P' || tag === 'DIV' || tag === 'TR' || tag === 'LI') {
        out += '\n'
      }
    } else if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue || ''
    }
  }
  return out.trim()
}

function isFromSentHeaderBlock(el: Element): boolean {
  const tag = el.tagName
  if (tag !== 'DIV' && tag !== 'P' && tag !== 'BLOCKQUOTE' && tag !== 'TABLE') return false
  // Avoid matching the entire email wrapper that happens to contain From:/Sent: deep inside
  const text = getElementTextWithBreaks(el)
  if (!text || text.length > 1200) return false
  if (!FROM_HEADER_RE.test(text) || !SENT_OR_DATE_RE.test(text)) return false
  if (!TO_OR_SUBJECT_RE.test(text)) return false
  // Must start near "From:" (or a horizontal rule / Original Message marker)
  return /^(?:[-_\s]*(?:original message|forwarded message)[-_\s]*)?from:/i.test(text)
}

function previousMeaningfulElement(node: Element): Element | null {
  let prev = node.previousSibling
  while (prev) {
    if (prev.nodeType === Node.TEXT_NODE) {
      if ((prev.nodeValue || '').trim().length > 0) return null
      prev = prev.previousSibling
      continue
    }
    if (prev.nodeType === Node.ELEMENT_NODE) {
      const el = prev as Element
      if (el.tagName === 'BR') {
        prev = prev.previousSibling
        continue
      }
      return el
    }
    prev = prev.previousSibling
  }
  return null
}

function collectFromNodeToEnd(startNode: Node): Node[] {
  const nodes: Node[] = []
  let cur: Node | null = startNode
  while (cur) {
    nodes.push(cur)
    cur = cur.nextSibling
  }
  return nodes
}

function findQuoteNodesToCollapse(root: HTMLElement): Node[] | null {
  // 1. Explicit client-specific quoted reply containers
  const explicitQuote = root.querySelector('[data-everybox-quote], .gmail_quote')
  if (explicitQuote && hasVisibleContentBefore(root, explicitQuote)) {
    return [explicitQuote]
  }

  const outlookReply =
    root.querySelector('#divRplyFwdMsg') ||
    root.querySelector('.OutlookMessageHeader')
  if (outlookReply) {
    let startEl: Element = outlookReply
    const prevEl = previousMeaningfulElement(outlookReply)
    if (prevEl && (prevEl.tagName === 'HR' || prevEl.id === 'appendonsend')) {
      startEl = prevEl
    }
    if (hasVisibleContentBefore(root, startEl)) {
      return collectFromNodeToEnd(startEl)
    }
  }

  // 2. Apple Mail / Thunderbird / standard <blockquote type="cite">
  const citeQuote = root.querySelector('blockquote[type="cite"]')
  if (citeQuote) {
    const prevEl = previousMeaningfulElement(citeQuote)
    const startEl = prevEl && isAttributionElement(prevEl) ? prevEl : citeQuote
    if (hasVisibleContentBefore(root, startEl)) {
      if (startEl !== citeQuote) {
        const nodes: Node[] = []
        let cur: Node | null = startEl
        while (cur) {
          nodes.push(cur)
          if (cur === citeQuote) break
          cur = cur.nextSibling
        }
        return nodes
      }
      return [citeQuote]
    }
  }

  // 3. Classic "On ... wrote:", "-----Original Message-----", or "From: ... Sent: ..." reply blocks
  const allElements = root.querySelectorAll('div, p, span, hr')
  for (const el of allElements) {
    if (el.closest('blockquote')) continue
    const text = (el.textContent || '').trim()

    // Check "On ... wrote:" or "-----Original Message-----"
    if (text && text.length <= 400 && (ON_WROTE_RE.test(text) || ORIGINAL_MSG_RE.test(text))) {
      // Only match leaf-ish attribution elements (not a big wrapper containing the whole message)
      const nextSib = el.nextElementSibling
      if (nextSib && hasVisibleContentBefore(root, el)) {
        if (nextSib.tagName === 'BLOCKQUOTE') {
          const nodes: Node[] = []
          let cur: Node | null = el
          while (cur) {
            nodes.push(cur)
            if (cur === nextSib) break
            cur = cur.nextSibling
          }
          return nodes
        }
        return collectFromNodeToEnd(el)
      }
    }

    // Check Outlook-style "From: ... Sent: ... To: ... Subject: ..." header block
    if (isFromSentHeaderBlock(el)) {
      // If `el` is a single-purpose wrapper around a matching child (e.g. <div><p>From:...</p></div>),
      // keep `el` so we also capture following sibling elements of the wrapper.
      // Only skip if `el` has other unrelated children alongside a narrower matching child.
      const nonEmptyChildren = Array.from(el.children).filter((c) => (c.textContent || '').trim().length > 0)
      const hasNarrowerChild = nonEmptyChildren.length > 1 && nonEmptyChildren.some((child) => isFromSentHeaderBlock(child))
      if (hasNarrowerChild) continue

      let startEl: Element = el
      const prevEl = previousMeaningfulElement(el)
      if (prevEl && prevEl.tagName === 'HR') {
        startEl = prevEl
      }
      if (hasVisibleContentBefore(root, startEl)) {
        return collectFromNodeToEnd(startEl)
      }
    }
  }

  // 4. Standard reply <blockquote> (nested reply blockquote or trailing blockquote after reply text)
  const blockquotes = Array.from(root.querySelectorAll('blockquote')).filter(
    (bq) => !bq.parentElement?.closest('blockquote')
  )
  for (const bq of blockquotes) {
    const prevEl = previousMeaningfulElement(bq)
    const hasAttr = prevEl ? isAttributionElement(prevEl) : false
    const isNestedReply = Boolean(bq.querySelector('blockquote'))
    const isTrailing = !hasSignificantContentAfter(root, bq)

    if (!hasAttr && !isNestedReply && !isTrailing) continue

    const startEl = hasAttr && prevEl ? prevEl : bq
    if (!hasVisibleContentBefore(root, startEl)) continue

    if (startEl !== bq) {
      const nodes: Node[] = []
      let cur: Node | null = startEl
      while (cur) {
        nodes.push(cur)
        if (cur === bq) break
        cur = cur.nextSibling
      }
      return nodes
    }
    return [bq]
  }

  return null
}

/**
 * Detects standard quoted-reply blocks inside `root` and collapses them behind
 * a sleek, accessible `...` toggle button.
 *
 * Returns the number of collapsed quoted-reply sections.
 */
export function collapseQuotedReplies(root: HTMLElement): number {
  const nodes = findQuoteNodesToCollapse(root)
  if (!nodes || nodes.length === 0) return 0

  const firstNode = nodes[0]
  const parent = firstNode.parentNode
  if (!parent) return 0

  const doc = root.ownerDocument
  const wrapper = doc.createElement('div')
  wrapper.className = 'eb-quote-collapse'
  wrapper.setAttribute('data-eb-quote-collapse', 'true')

  const toggle = doc.createElement('button')
  toggle.type = 'button'
  toggle.className = 'eb-quote-toggle'
  toggle.textContent = '...'
  toggle.setAttribute('aria-expanded', 'false')
  toggle.setAttribute('aria-label', 'Show quoted text')
  toggle.title = 'Show quoted text'

  const content = doc.createElement('div')
  content.className = 'eb-quote-content'
  content.hidden = true

  toggle.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const nextExpanded = content.hidden
    content.hidden = !nextExpanded
    toggle.setAttribute('aria-expanded', String(nextExpanded))
    const label = nextExpanded ? 'Hide quoted text' : 'Show quoted text'
    toggle.setAttribute('aria-label', label)
    toggle.title = label
  })

  parent.insertBefore(wrapper, firstNode)
  for (const node of nodes) {
    content.appendChild(node)
  }
  wrapper.appendChild(toggle)
  wrapper.appendChild(content)

  return 1
}
