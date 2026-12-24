import { asciiDomain } from './classifier'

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

/** The host in lower-case ASCII, or null when it does not name a server on the web. */
function webHost(rawHost: string): string | null {
  if (rawHost.length > 253) return null
  let host = rawHost.toLowerCase()
  if (/[^\x21-\x7e]/.test(host)) {
    host = host.normalize('NFKC').toLowerCase()
    if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(host)) return null
    host = asciiDomain(host)
  }
  if (host === 'localhost') return host
  if (!/^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/.test(host)) return null
  // A name that ends in a number is read as an IPv4 address
  if (/\.\d+$/.test(host) && !/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.|$)){4}$/.test(host)) return null
  return host
}

/**
 * The `https:` address a bare `https://...` or `www....` text stands for, in the form a URL parser
 * would write it, or null: also for plain `http:` and for `user@host`, which can pass for another
 * site. Written without `URL`, because React Native's own cannot read an address.
 */
export function bareHttpsHref(rawUrl: string): string | null {
  const address = /^https:\/\//i.test(rawUrl) ? rawUrl.slice(8) : /^www\./i.test(rawUrl) ? rawUrl : null
  if (address === null || /[\u0000-\u001f\u007f]/.test(address)) return null
  const hostEnd = address.search(/[/?#]/)
  const authority = hostEnd === -1 ? address : address.slice(0, hostEnd)
  const rest = hostEnd === -1 ? '' : address.slice(hostEnd)
  // Neither a user name nor a backslash fits this, so both leave the text unlinked
  const parts = /^([^:@\\]+)(?::(\d{0,5}))?$/.exec(authority)
  const host = parts && webHost(parts[1])
  if (!parts || !host) return null
  const port = Number(parts[2] || 443)
  if (port > 65535) return null
  const path = rest.replace(/[^\x21-\x7e]/gu, (ch) => (/^[\ud800-\udfff]$/.test(ch) ? '%EF%BF%BD' : encodeURIComponent(ch)))
  return `https://${host}${port === 443 ? '' : `:${port}`}${path.startsWith('/') ? '' : '/'}${path}`
}

export interface BareLink {
  start: number
  end: number
  href: string
}

/**
 * Where `text` holds bare https and www addresses, in order, in one pass over the text that stops
 * after `limit` links.
 */
export function findBareHttpsLinks(text: string, limit = Infinity): BareLink[] {
  const links: BareLink[] = []
  for (const match of text.matchAll(BARE_URL_REGEX)) {
    if (links.length >= limit) break
    const { url } = trimTrailingUrlPunctuation(match[0])
    const href = bareHttpsHref(url)
    if (href) links.push({ start: match.index, end: match.index + url.length, href })
  }
  return links
}
