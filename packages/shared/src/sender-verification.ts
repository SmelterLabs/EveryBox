// How long the header a server writes gets; what is longer proves nothing
const MAX_AUTH_RESULTS_CHARS = 8192
// Marks a comment that touched a value, so the value cannot pass for the part before the comment
const JOINED = '\u0001'

// The header without comments and with quoted strings as single tokens, so text inside either can never read
// as a result of its own. Undefined when a comment or quote does not close where it should: a value a sender
// chose (a signing domain, an envelope address) may then have swallowed or opened part of the header.
function plainAuthResults(header: string): string | undefined {
  if (header.length > MAX_AUTH_RESULTS_CHARS) return undefined
  let plain = ''
  let depth = 0
  let quoted = false
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]
    if (ch === '\\') i++
    else if (quoted) {
      if (ch === '"') quoted = false
      else plain += ch === ';' || ch === '=' || /\s/.test(ch) ? '_' : ch
    } else if (ch === '(') {
      if (depth === 0 && plain && !/[\s;]$/.test(plain)) plain += JOINED
      depth++
    } else if (ch === ')') {
      if (depth === 0) return undefined
      depth--
    } else if (depth === 0) {
      if (ch === '"') quoted = true
      else plain += ch
    }
  }
  return depth === 0 && !quoted ? plain.toLowerCase() : undefined
}

/**
 * The name of the server that wrote an Authentication-Results header, without the part that differs between the
 * machines of one provider. '' for a server that writes its results without a name; undefined when unreadable.
 */
export function authServerName(header: string): string | undefined {
  const first = plainAuthResults(header)?.split(';', 1)[0].trim().split(/\s/, 1)[0]
  if (first === undefined) return undefined
  if (first.includes('=')) return ''
  const labels = first.split('.')
  // "co.uk" and the like name no provider
  const keep = labels.length > 2 && /^(?:com?|org?|net?|ac|gov?|edu)\.[a-z]{2}$/.test(labels.slice(-2).join('.')) ? 3 : 2
  return labels.slice(-keep).join('.')
}

/**
 * The Authentication-Results values that can be the receiving server's, from a message's header lines in the
 * order they stand (any other lines may be left out, except `Received`). A server adds its lines on top of what
 * it was sent, so what stands above the first `Received` line is not the sender's: a server that writes one
 * header for each check has them all there. Anywhere else only the topmost one can be the server's, since the
 * next may already be the sender's.
 */
function serverHeaders(headers: string): { values: string[]; aboveReceived: boolean } {
  const top: string[] = []
  let belowReceived = false
  for (const line of headers.split(/\r?\n(?![ \t])/)) {
    const field = /^(authentication-results|received):([\s\S]*)$/i.exec(line)
    if (!field) continue
    if (field[1].toLowerCase() === 'received') {
      if (top.length > 0) return { values: top, aboveReceived: true }
      belowReceived = true
    } else {
      top.push(field[2])
      if (belowReceived || top.length === 20) break
    }
  }
  return { values: top.slice(0, 1), aboveReceived: false }
}

/** Header lines as `judgeSender` reads them, from the name and value pairs a mail service hands out. */
export function headerLines(headers: { name?: string | null; value?: string | null }[] | null | undefined): string {
  return (headers || [])
    .filter((h) => /^(?:authentication-results|received)$/i.test(h.name || ''))
    .map((h) => `${h.name}: ${(h.value || '').replace(/[\r\n]+/g, ' ')}`)
    .join('\r\n')
}

const DAY_MS = 86_400_000
// How much of the Inbox is remembered: the last days on which mail came, and a few messages of each
const SAMPLE_DAYS = 30
const SAMPLE_PER_DAY = 8

// Which messages of a day are kept: not the first, or a sender who mails just after midnight fills the sample
function lot(key: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
  return Math.imul(hash ^ (hash >>> 15), 0x85ebca6b) >>> 0
}

/**
 * Learns the name the account's own mail server signs its results with, from Inbox mail as it is seen. `stored`
 * is what the last call returned as `sample` (JSON); `inbox` are Inbox messages, each with a key of its own, its
 * header lines and the time the server received it.
 *
 * Any sender can write such a header, and it is on top when the server adds none. So a name counts only when it
 * is on ten messages or more, and on at least half the mail of three days or more and of at least half the days
 * seen: a burst of mail is one day, however large, and when a message arrived is the server's word. (Mail
 * between colleagues on one server often has no result, so not every message needs one.) That is enough for
 * results above the first `Received` line, where no sender can write. Below it the sender may have written them,
 * so there it takes seven days and 60% of all mail seen. A learned name stays while it is still seen.
 */
export function learnAuthServerOverTime(
  stored: string | null | undefined,
  inbox: { key: string; headers?: string | null; receivedAt: number }[]
): { server: string | undefined; sample: string } {
  let known: string | undefined
  type Seen = [name: string | null, day: number, aboveReceived: boolean]
  let seen = new Map<string, Seen>()
  try {
    const before = JSON.parse(stored || '{}') as { server?: string; seen?: [string, Seen][] }
    seen = new Map(before.seen)
    known = before.server
  } catch {
    // Unreadable: learn again
  }
  for (const m of inbox) {
    if (!Number.isFinite(m.receivedAt)) continue
    const { values, aboveReceived } = serverHeaders(m.headers || '')
    const name = values.length === 0 ? null : (authServerName(values[0]) ?? null)
    seen.set(m.key, [name, Math.floor(m.receivedAt / DAY_MS), aboveReceived])
  }

  const byDay = new Map<number, [string, Seen][]>()
  for (const entry of seen) byDay.set(entry[1][1], [...(byDay.get(entry[1][1]) ?? []), entry])
  const days = [...byDay]
    .sort((a, b) => b[0] - a[0])
    .slice(0, SAMPLE_DAYS)
    .map(([, mail]) => mail.sort((a, b) => lot(a[0]) - lot(b[0])).slice(0, SAMPLE_PER_DAY))
  const all = days.flat().map(([, m]) => m)
  const named = all.filter(([name]) => name !== null)

  let server = known
  if (server === undefined || !named.some(([name]) => name === server)) {
    const isServer = (name: string, aboveOnly: boolean): boolean => {
      const by = (m: Seen): boolean => m[0] === name && (m[2] || !aboveOnly)
      const count = all.filter(by).length
      const daysWith = days.filter((mail) => mail.filter(([, m]) => by(m)).length * 2 >= mail.length).length
      if (count < 10 || daysWith * 2 < days.length) return false
      return aboveOnly ? daysWith >= 3 && count >= named.length * 0.7 : daysWith >= 7 && count >= all.length * 0.6
    }
    const names = [...new Set(named.map(([name]) => name as string))]
    server = names.find((name) => isServer(name, true)) ?? names.find((name) => isServer(name, false))
  }
  const kept = days.reverse().flat()
  return { server, sample: JSON.stringify({ server, seen: kept }) }
}

/**
 * What the account's own mail server says about a message's From address, given the message's header lines (see
 * `serverHeaders`) and the server's name. `verified` has three answers:
 * - true: the server vouched for the From domain. When it gives a DMARC result, that decides; otherwise a DKIM or
 *   SPF pass for the From domain or a parent of it does. A sub-domain never vouches for its parent: on a domain
 *   that gives names away, anybody can have one.
 * - false: the server checks senders, and did not vouch for this one.
 * - undefined: nobody checked. No such server is known for the account, or what it wrote here is only about
 *   other things than the sender.
 * `refused` is set when the server found that the From domain did not send the message (a DMARC failure).
 */
export function judgeSender(
  headers: string,
  fromEmail: string,
  trustedServer: string | undefined
): { verified: boolean | undefined; refused: boolean } {
  if (trustedServer === undefined) return { verified: undefined, refused: false }
  const top = serverHeaders(headers).values
  const foreign = top.findIndex((header) => authServerName(header) !== trustedServer)
  // The first part of a header names the server that wrote it; each later part is one result
  const results = (foreign < 0 ? top : top.slice(0, foreign)).flatMap((header) =>
    (plainAuthResults(header) ?? '')
      .split(';')
      .slice(trustedServer === '' ? 0 : 1)
      .filter((part) => part.trim())
      .map((part) => {
        const [method = '', ...props] = part.trim().split(/\s+/)
        // A comment may touch the result word ("pass(p=reject)"), never a domain
        const [name, result = ''] = method.replaceAll(JOINED, '').split('=')
        return { name, result, prop: (key: string): string => props.find((p) => p.startsWith(`${key}=`))?.slice(key.length + 1) || '' }
      })
  )
  // A server that writes each check in a header of its own, of which only this one can be told to be its
  if (results.length > 0 && results.every((r) => r.name === 'bimi' || r.name === 'arc')) return { verified: undefined, refused: false }

  const dmarc = results.filter((r) => r.name === 'dmarc')
  const refused = dmarc.some((r) => r.result === 'fail')
  const at = fromEmail.lastIndexOf('@')
  const fromDomain = fromEmail.slice(at + 1).trim().toLowerCase().replace(/\.$/, '')
  // A second DMARC result can only be text that got into the header
  if (at < 0 || !fromDomain || dmarc.length > 1) return { verified: false, refused }

  // The same domain or its parent (never a bare top-level label)
  const aligned = (domain: string): boolean =>
    /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(domain) &&
    (domain === fromDomain || (domain.includes('.') && fromDomain.endsWith(`.${domain}`)))
  const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1)

  if (dmarc[0]?.result === 'pass') return { verified: aligned(dmarc[0].prop('header.from')), refused }
  // "none" and "bestguesspass" mean the domain has no DMARC policy
  if (dmarc[0] && dmarc[0].result !== 'none' && dmarc[0].result !== 'bestguesspass') return { verified: false, refused }
  const verified = results.some(
    (r) =>
      r.result === 'pass' &&
      ((r.name === 'dkim' && aligned(r.prop('header.d') || domainOf(r.prop('header.i')))) ||
        (r.name === 'spf' && aligned(domainOf(r.prop('smtp.mailfrom')))))
  )
  return { verified, refused }
}

/**
 * Whether what a message does in its sender's name may count: Autopilot acting on a whole conversation, a reply
 * drawing on the calendar, a change to a meeting by its organizer. Not when the mail server checks senders and did
 * not vouch for this one. Where nobody checks, the From address has to do, as it does for the person reading it.
 * (Loading pictures by themselves asks for more: `verified` must be true.)
 */
export function mayActForSender(verified: boolean | undefined): boolean {
  return verified !== false
}
