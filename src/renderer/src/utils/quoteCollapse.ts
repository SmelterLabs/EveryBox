const ORIGINAL_MSG_RE = /^-{2,}\s*(?:original message|forwarded message)\s*-{2,}$/i
const FROM_HEADER_RE = /\bfrom:\s*.+/i
const SENT_OR_DATE_RE = /\b(?:sent|date):\s*.+/i
const TO_OR_SUBJECT_RE = /\b(?:to|subject):\s*.+/i

const HEADER_START_RE = /^(?:[-_\s]*(?:original message|forwarded message)[-_\s]*)?from:/i
// How much of a message (text and elements) is read again to find a reply header before giving up
const MAX_HEADER_WORK = 1_000_000

const SKIP_TEXT_PARENTS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'TITLE'])

// Where things are in the message, from one walk over it. The questions below are asked for many
// elements, and answering each by walking again takes quadratic time on a message made for that.
interface MessageOutline {
  /** Position of a node in document order, and of the last node inside it */
  start: Map<Node, number>
  end: Map<Node, number>
  /** Characters of text, without white space, before each element ends minus before it starts */
  textLength: Map<Node, number>
  insideBlockquote: Set<Node>
  /** First and last node a reader sees: text or an image */
  firstVisible: number
  lastText: number
  images: HTMLImageElement[]
}

function outlineMessage(root: HTMLElement): MessageOutline {
  const outline: MessageOutline = {
    start: new Map(),
    end: new Map(),
    textLength: new Map(),
    insideBlockquote: new Set(),
    firstVisible: Infinity,
    lastText: -1,
    images: []
  }
  let position = 0
  let textSoFar = 0
  let quotes = 0
  const textBefore = new Map<Node, number>()
  const enter = (node: Node): void => {
    position += 1
    outline.start.set(node, position)
    textBefore.set(node, textSoFar)
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (quotes > 0) outline.insideBlockquote.add(node)
      const tag = (node as Element).tagName
      if (tag === 'BLOCKQUOTE') quotes += 1
      if (tag === 'IMG') {
        outline.images.push(node as HTMLImageElement)
        outline.firstVisible = Math.min(outline.firstVisible, position)
      }
    } else if (node.nodeType === Node.TEXT_NODE) {
      const length = (node.nodeValue || '').replace(/\s+/g, '').length
      textSoFar += length
      if (length > 0 && !SKIP_TEXT_PARENTS.has(node.parentElement?.tagName || '')) {
        outline.firstVisible = Math.min(outline.firstVisible, position)
        outline.lastText = position
      }
    }
  }
  const leave = (node: Node): void => {
    outline.end.set(node, position)
    outline.textLength.set(node, textSoFar - textBefore.get(node)!)
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'BLOCKQUOTE') quotes -= 1
  }
  let node: Node | null = root.firstChild
  while (node && node !== root) {
    enter(node)
    if (node.firstChild) {
      node = node.firstChild
      continue
    }
    leave(node)
    while (node !== root && !node.nextSibling) {
      node = node.parentNode!
      if (node !== root) leave(node)
    }
    if (node !== root) node = node.nextSibling
  }
  return outline
}

/**
 * Returns true if there is visible content (non-whitespace text or an image) strictly before
 * `target` in document order. Prevents collapsing the entire email when a message starts
 * immediately with a blockquote.
 */
function hasVisibleContentBefore(outline: MessageOutline, target: Node): boolean {
  return outline.firstVisible < outline.start.get(target)!
}

/**
 * Returns true if there is meaningful visible content after `lastNode`. An image right beside it, or
 * beside something it is in, is not: that is where tracking pixels are.
 */
function hasSignificantContentAfter(outline: MessageOutline, lastNode: Node): boolean {
  const end = outline.end.get(lastNode)!
  if (outline.lastText > end) return true
  const later = outline.images.slice(-50).filter((img) => outline.start.get(img)! > end)
  return later.some((img) => {
    const parent = img.parentNode!
    return outline.end.has(parent) && !(outline.start.get(parent)! <= end && outline.end.get(parent)! >= end)
  })
}

// "On <date>, <name> wrote:"
function isOnWroteLine(text: string): boolean {
  if (!/^on\s/i.test(text) || !/\bwrote:$/i.test(text)) return false
  const middle = text.slice(2, -'wrote:'.length)
  return middle.length > 4 && middle.trimStart().length <= 300
}

function isAttributionElement(el: Element | null): boolean {
  if (!el) return false
  if (el.classList.contains('gmail_attr') || el.classList.contains('moz-cite-prefix')) return true
  const text = (el.textContent || '').trim()
  if (!text || text.length > 400) return false
  return isOnWroteLine(text) || ORIGINAL_MSG_RE.test(text)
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
  // Must start near "From:" (or a horizontal rule / Original Message marker)
  if (!HEADER_START_RE.test((el.textContent || '').trim())) return false
  // Avoid matching the entire email wrapper that happens to contain From:/Sent: deep inside
  const text = getElementTextWithBreaks(el)
  if (!text || text.length > 1200) return false
  if (!FROM_HEADER_RE.test(text) || !SENT_OR_DATE_RE.test(text)) return false
  return TO_OR_SUBJECT_RE.test(text)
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
  const outline = outlineMessage(root)
  // 1. Explicit client-specific quoted reply containers
  const explicitQuote = root.querySelector('[data-everybox-quote], .gmail_quote')
  if (explicitQuote && hasVisibleContentBefore(outline, explicitQuote)) {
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
    if (hasVisibleContentBefore(outline, startEl)) {
      return collectFromNodeToEnd(startEl)
    }
  }

  // 2. Apple Mail / Thunderbird / standard <blockquote type="cite">
  const citeQuote = root.querySelector('blockquote[type="cite"]')
  if (citeQuote) {
    const prevEl = previousMeaningfulElement(citeQuote)
    const startEl = prevEl && isAttributionElement(prevEl) ? prevEl : citeQuote
    if (hasVisibleContentBefore(outline, startEl)) {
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
  let work = 0
  for (const el of allElements) {
    // A reply header is short, so anything longer is a wrapper
    if (outline.insideBlockquote.has(el) || outline.textLength.get(el)! > 1200) continue
    work += outline.end.get(el)! - outline.start.get(el)! + outline.textLength.get(el)!
    if (work > MAX_HEADER_WORK) break
    const text = (el.textContent || '').trim()

    // Check "On ... wrote:" or "-----Original Message-----"
    if (text && text.length <= 400 && (isOnWroteLine(text) || ORIGINAL_MSG_RE.test(text))) {
      // Only match leaf-ish attribution elements (not a big wrapper containing the whole message)
      const nextSib = el.nextElementSibling
      if (nextSib && hasVisibleContentBefore(outline, el)) {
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
      if (hasVisibleContentBefore(outline, startEl)) {
        return collectFromNodeToEnd(startEl)
      }
    }
  }

  // 4. Standard reply <blockquote> (nested reply blockquote or trailing blockquote after reply text)
  const blockquotes = Array.from(root.querySelectorAll('blockquote')).filter((bq) => !outline.insideBlockquote.has(bq))
  for (const bq of blockquotes) {
    const prevEl = previousMeaningfulElement(bq)
    const hasAttr = prevEl ? isAttributionElement(prevEl) : false
    const isNestedReply = Boolean(bq.querySelector('blockquote'))
    const isTrailing = !hasSignificantContentAfter(outline, bq)

    if (!hasAttr && !isNestedReply && !isTrailing) continue

    const startEl = hasAttr && prevEl ? prevEl : bq
    if (!hasVisibleContentBefore(outline, startEl)) continue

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

const QUOTES = 'blockquote, .gmail_quote'

export interface ContainQuotesOptions {
  /** Only wrap `<style>` elements inside quotes with `@scope` without reading/writing box styles. */
  stylesOnly?: boolean
}

export interface CollapseQuotedRepliesOptions {
  /**
   * Called synchronously right after a collapsed `.eb-quote-content` becomes visible
   * (`content.hidden = false`) when the user clicks the `...` toggle button.
   */
  onExpand?: (content: HTMLElement) => void
  /**
   * When true, start with the detected quoted/forwarded block visible on load while still
   * mounting the `...` toggle button so the user can collapse or re-expand it.
   */
  defaultExpanded?: boolean
}

/**
 * Keeps quoted mail in its own place. Someone else wrote it, so it must not cover or restyle the
 * newer text around it. The reader's stylesheet pins each quote; this takes away what would win over
 * those rules (inline !important), and settles what a stylesheet cannot: negative margins, and a
 * display that leaves no box to hold the content.
 */
export function containQuotes(root: HTMLElement, options?: ContainQuotesOptions): void {
  // Last one first, since each goes to the front of its quote
  for (const style of Array.from(root.querySelectorAll<HTMLStyleElement>(`:is(${QUOTES}) style`)).reverse()) {
    if (style.hasAttribute('data-eb-quote-scoped')) continue
    // Written back from the parsed rules, so a stray brace cannot end the scope: the style's parent
    const rules = Array.from(style.sheet?.cssRules || [], (rule) => rule.cssText).join('\n')
    style.textContent = `@scope {${rules.replaceAll('.email-root', ':scope')}}`
    style.setAttribute('data-eb-quote-scoped', 'true')
    style.closest(QUOTES)!.prepend(style)
  }

  if (options?.stylesOnly) return

  const quotes = Array.from(root.querySelectorAll<HTMLElement>(QUOTES)).filter(
    (quote) => !quote.closest('[data-eb-quote-deferred="true"]')
  )
  // All reads before all writes: in turns, the browser would work out the styles again every time
  const boxes = quotes.map((quote) => {
    const { display, marginTop, marginBottom } = getComputedStyle(quote)
    return { display: display === 'none' ? 'none' : 'block', 'margin-top': marginTop, 'margin-bottom': marginBottom }
  })
  quotes.forEach((quote, i) => {
    for (const name of Array.from(quote.style)) {
      if (quote.style.getPropertyPriority(name)) quote.style.setProperty(name, quote.style.getPropertyValue(name))
    }
    quote.style.setProperty('display', boxes[i].display, 'important')
    for (const side of ['margin-top', 'margin-bottom'] as const) {
      quote.style.setProperty(side, `${Math.max(0, parseFloat(boxes[i][side]) || 0)}px`, 'important')
    }
  })
}

/**
 * Detects standard quoted-reply blocks inside `root` and collapses them behind
 * a sleek, accessible `...` toggle button.
 *
 * Returns the number of collapsed quoted-reply sections.
 */
export function collapseQuotedReplies(root: HTMLElement, options?: CollapseQuotedRepliesOptions): number {
  const nodes = findQuoteNodesToCollapse(root)
  if (!nodes || nodes.length === 0) return 0

  const firstNode = nodes[0]
  const parent = firstNode.parentNode
  if (!parent) return 0

  const doc = root.ownerDocument
  const wrapper = doc.createElement('div')
  wrapper.className = 'eb-quote-collapse'
  wrapper.setAttribute('data-eb-quote-collapse', 'true')

  const startExpanded = Boolean(options?.defaultExpanded)
  const initialLabel = startExpanded ? 'Hide quoted text' : 'Show quoted text'

  const toggle = doc.createElement('button')
  toggle.type = 'button'
  toggle.className = 'eb-quote-toggle'
  toggle.textContent = '...'
  toggle.setAttribute('aria-expanded', String(startExpanded))
  toggle.setAttribute('aria-label', initialLabel)
  toggle.title = initialLabel

  const content = doc.createElement('div')
  content.className = 'eb-quote-content'
  content.hidden = !startExpanded

  toggle.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const nextExpanded = content.hidden
    content.hidden = !nextExpanded
    toggle.setAttribute('aria-expanded', String(nextExpanded))
    const label = nextExpanded ? 'Hide quoted text' : 'Show quoted text'
    toggle.setAttribute('aria-label', label)
    toggle.title = label
    if (nextExpanded) {
      options?.onExpand?.(content)
    }
  })

  parent.insertBefore(wrapper, firstNode)
  for (const node of nodes) {
    content.appendChild(node)
  }
  wrapper.appendChild(toggle)
  wrapper.appendChild(content)

  return 1
}
