// Match http(s)://... or www.<domain>... (not preceded by a word char or @)
export const BARE_URL_REGEX = /(?:https?:\/\/|(?<![\w@])www\.)[^\s<>"'`]+/gi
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
