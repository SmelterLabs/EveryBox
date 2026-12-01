/**
 * Whether the receiving mail server vouched for a message's From domain, given the message's
 * Authentication-Results header values in the order they appear. Only the topmost header counts:
 * the receiving server adds it last, and a sender can write any number of lower ones into the
 * message. True only for a DMARC pass on the From domain (or its parent), or a DKIM or SPF pass
 * on a domain aligned with it.
 */
export function isFromDomainVerified(authResults: string[], fromEmail: string): boolean {
  const at = fromEmail.lastIndexOf('@')
  const fromDomain = fromEmail.slice(at + 1).trim().toLowerCase().replace(/\.$/, '')
  if (at < 0 || !fromDomain || authResults.length === 0) return false

  // One pass that drops comments and turns quoted strings into single tokens, so text inside
  // either can never read as a result of its own
  const value = authResults[0].slice(0, 8192)
  let plain = ''
  let depth = 0
  let quoted = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '\\') i++
    else if (quoted) {
      if (ch === '"') quoted = false
      else plain += ch === ';' || ch === '=' || /\s/.test(ch) ? '_' : ch
    } else if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      if (ch === '"') quoted = true
      else plain += ch
    }
  }

  // The same domain, its parent (never a bare top-level label) or, where allowed, a sub-domain of it
  const aligned = (domain: string, subdomainToo: boolean): boolean =>
    domain === fromDomain ||
    (domain.includes('.') && fromDomain.endsWith(`.${domain}`)) ||
    (subdomainToo && domain.endsWith(`.${fromDomain}`))
  const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1)

  // The first part names the server that wrote the header; each later part is one result
  return plain
    .toLowerCase()
    .split(';')
    .slice(1)
    .some((part) => {
      const [method, ...props] = part.trim().split(/\s+/)
      const prop = (name: string): string => props.find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1) || ''
      if (method === 'dmarc=pass') return aligned(prop('header.from'), false)
      if (method === 'dkim=pass') return aligned(prop('header.d') || domainOf(prop('header.i')), true)
      if (method === 'spf=pass') return aligned(domainOf(prop('smtp.mailfrom')), true)
      return false
    })
}
