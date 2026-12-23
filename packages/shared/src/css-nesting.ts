// Applying styles nested deeper than any real mail has can take the browser minutes, or end the
// page: color-mix() doubles its work with every level, and some thousand rules inside each other
// overflow its stack. Real mail nests a few levels.
const MAX_RULES = 32
const MAX_BRACKETS = 8

/**
 * Whether CSS nests too deep to be read safely. Reads brackets the way CSS does: one closes only
 * when it matches the last one opened, and brackets in a string, comment or url() are text.
 */
export function isNestedTooDeep(css: string): boolean {
  const open: string[] = []
  let brackets = 0
  const tokens =
    /\\[^]|\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\n\r\f])*"?|'(?:\\[^]|[^'\\\n\r\f])*'?|url\(\s*(?!["'\s])(?:\\[^]|[^)\\])*\)?|[{}()[\]]/gi
  for (const [token] of css.matchAll(tokens)) {
    if (token === '{') open.push('}')
    else if (token === '(' || token === '[') {
      open.push(token === '(' ? ')' : ']')
      brackets += 1
    } else if (token === open[open.length - 1]) {
      open.pop()
      if (token !== '}') brackets -= 1
    }
    if (brackets > MAX_BRACKETS || open.length > MAX_RULES + MAX_BRACKETS) return true
  }
  return false
}
