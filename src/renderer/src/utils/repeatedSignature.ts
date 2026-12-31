const SKIPPED = 'style, script, title, template, .eb-quote-collapse'
const BLOCKS = 'address, blockquote, center, div, h1, h2, h3, h4, h5, h6, li, p, pre, section, table, td, th, tr'
// Shorter endings ("Thanks!") are part of the message; longer ones are not a signature
const MIN_LENGTH = 10
const MAX_LENGTH = 2000
// A signature further into an email than this is not looked for
const MAX_PREVIOUS = 100_000

const squash = (text: string | null): string => (text || '').replace(/\s+/g, '')

/**
 * Finds the ending of an email that its sender's previous email also has, which is their signature.
 * Returns the elements that make it up, for the caller to hide. `previousHtml` must be from before
 * this email: a later one can quote all of it.
 */
export function findRepeatedSignature(root: HTMLElement, previousHtml: string): HTMLElement[] {
  // Parsed on its own, where nothing in it runs or loads
  const previousBody = new DOMParser().parseFromString(previousHtml, 'text/html').body
  previousBody.querySelectorAll('style, script, title, template').forEach((el) => el.remove())
  const previous = squash(previousBody.textContent).slice(0, MAX_PREVIOUS)

  // Read backwards from the end, one piece of text at a time, for as long as the two emails agree
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (node) =>
    node instanceof Element && node.matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  )
  while (walker.lastChild());
  let ending = ''
  let start: Text | null = null
  let below: Text | null = null
  let breakBetween = false
  for (let node: Node | null = walker.currentNode; node; node = walker.previousNode()) {
    if (node.nodeName === 'BR') breakBetween = true
    if (node.nodeType !== Node.TEXT_NODE || !squash(node.nodeValue)) continue
    // Only here is it known that there is a line above, so an email is never hidden whole
    const startsLine =
      below && (breakBetween || below.parentElement!.closest(BLOCKS) !== node.parentElement!.closest(BLOCKS))
    if (startsLine && ending.length >= MIN_LENGTH) start = below
    ending = squash(node.nodeValue) + ending
    if (ending.length > MAX_LENGTH || !previous.includes(ending)) break
    below = node as Text
    breakBetween = false
  }
  if (!start) return []

  // Everything from there on, as few whole elements as possible, leaving quoted mail alone
  const signature: HTMLElement[] = []
  const take = (node: Node): void => {
    if (node instanceof HTMLElement) {
      if (node.matches('.eb-quote-collapse')) return
      if (node.querySelector('.eb-quote-collapse')) Array.from(node.childNodes).forEach(take)
      else signature.push(node)
    } else if (squash(node.nodeValue)) {
      const span = root.ownerDocument.createElement('span')
      node.parentNode!.replaceChild(span, node)
      span.append(node)
      signature.push(span)
    }
  }
  // From the outermost element that begins with it, so no empty paragraph stays behind
  let first: Node = start
  while (!first.previousSibling && first.parentNode !== root) first = first.parentNode!
  let from = first
  while (from !== root) {
    const parent: Node = from.parentNode!
    const following: Node[] = []
    for (let next = from.nextSibling; next; next = next.nextSibling) following.push(next)
    if (from === first) take(first)
    following.forEach(take)
    from = parent
  }

  // With the blank lines above it
  for (let above = signature[0]?.previousSibling; above; above = above.previousSibling) {
    if (squash(above.textContent)) break
    if (!(above instanceof HTMLElement)) continue
    if (above.matches('img, style') || above.querySelector('img, style')) break
    signature.push(above)
  }
  return signature
}
