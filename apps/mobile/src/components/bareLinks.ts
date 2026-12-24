import { toASCII } from 'tr46'
import { BARE_URL_REGEX, trimTrailingUrlPunctuation } from '@everybox/shared'

/** The host in lower-case ASCII, or null when it does not name a server on the web. */
function webHost(rawHost: string): string | null {
  if (rawHost.length > 253) return null
  let host = rawHost.toLowerCase()
  if (/[^\x21-\x7e]|xn--/i.test(rawHost)) {
    // With the choices the URL standard makes, so the name is the one a browser would open
    host = toASCII(rawHost, { checkBidi: true, checkJoiners: true }) ?? ''
  }
  if (host === 'localhost') return host
  if (!/^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/.test(host)) return null
  // A name that ends in a number is read as an IPv4 address
  if (/\.(?:\d+|0x[\da-f]*)$/.test(host) && !/^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.|$)){4}$/.test(host)) return null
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
  if (limit <= 0) return links
  for (const match of text.matchAll(BARE_URL_REGEX)) {
    const { url } = trimTrailingUrlPunctuation(match[0])
    const href = bareHttpsHref(url)
    if (!href) continue
    links.push({ start: match.index, end: match.index + url.length, href })
    // Before the next match is looked for, which could mean reading all the text that is left
    if (links.length >= limit) break
  }
  return links
}
