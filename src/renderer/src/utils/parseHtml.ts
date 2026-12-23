import { isNestedTooDeep } from '../../../../packages/shared/src/css-nesting'

const CSS_ATTRIBUTE = /(style|sizes|media)(?=\s*=)/gi

/**
 * The same HTML, or without any styles when they nest too deep. The browser reads styles while it
 * reads HTML, so this comes first: a first reading looks at them under names that mean nothing to it.
 */
export function limitStyles(html: string): string {
  if (!/style|sizes|media/i.test(html)) return html
  const inert = html.replace(/<(\/?)style(?=[\s/>])/gi, '<$1noembed').replace(CSS_ATTRIBUTE, 'data-css-$1')
  const doc = new DOMParser().parseFromString(inert, 'text/html')
  for (const el of doc.querySelectorAll('noembed, [data-css-style], [data-css-sizes], [data-css-media]')) {
    if (el.localName === 'noembed' && isNestedTooDeep(el.textContent || '')) return inert
    for (const name of ['data-css-style', 'data-css-sizes', 'data-css-media']) {
      if (isNestedTooDeep(el.getAttribute(name) || '')) return inert
    }
  }
  return html
}

/** Reads HTML that someone else wrote, without running or loading anything in it */
export function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(limitStyles(html), 'text/html')
}
