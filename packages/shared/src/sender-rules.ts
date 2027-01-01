import { isSharedMailDomain, registrableDomain } from './domains'

/**
 * What the person decided about a sender with Spam or Not spam. `sender` is a company's domain, which covers its
 * sub-domains too, or one address where the domain belongs to many people.
 */
export interface SenderRule {
  sender: string
  action: 'block' | 'allow'
  /**
   * Blocks only mail that fails the sender check. Set when the message marked as spam was a forgery, so a scam
   * in a bank's name does not send the bank's own mail to Junk.
   */
  forgedOnly?: boolean
  /** When it was decided; mail that arrived before stays where it is */
  since: number
}

/** What a click changed in the list, so Undo can take back exactly that. */
export interface SenderRuleChange {
  added: SenderRule[]
  removed: SenderRule[]
}

export const SENDER_RULES_MAX = 5000

const ADDRESS = /^[^\s@<>,;"']+@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/

const clean = (email: string): string => (email || '').trim().toLowerCase()
const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1)

/** The list as it was stored or sent, without anything that is not a rule. */
export function parseSenderRules(raw: unknown): SenderRule[] {
  let list = raw
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(list)) return []
  const rules = new Map<string, SenderRule>()
  for (const item of list as Partial<SenderRule>[]) {
    const sender = typeof item?.sender === 'string' ? clean(item.sender) : ''
    if (sender.length > 254 || !(ADDRESS.test(sender) || DOMAIN.test(sender))) continue
    if (item.action !== 'block' && item.action !== 'allow') continue
    rules.set(sender, {
      sender,
      action: item.action,
      ...(item.action === 'block' && item.forgedOnly === true ? { forgedOnly: true } : {}),
      since: Number.isFinite(item.since) ? Number(item.since) : 0
    })
  }
  return [...rules.values()].slice(-SENDER_RULES_MAX)
}

/**
 * Who a decision about this sender is about: the company's domain, or the address alone when others write from the
 * same domain (gmail.com, an internet provider) or the person does. Undefined for the person's own address, which
 * spam often carries, and for what is no address.
 */
export function senderScope(email: string, ownEmails: readonly string[]): string | undefined {
  const address = clean(email)
  const own = ownEmails.map(clean)
  if (!ADDRESS.test(address) || own.includes(address)) return undefined
  const domain = domainOf(address)
  const company = registrableDomain(domain)
  if (!company || !DOMAIN.test(company) || /^[\d.]+$/.test(company) || isSharedMailDomain(domain)) return address
  return own.some((o) => registrableDomain(domainOf(o)) === company) ? address : company
}

function covers(rule: SenderRule, address: string): boolean {
  if (rule.sender.includes('@')) return rule.sender === address
  const domain = domainOf(address)
  return domain === rule.sender || domain.endsWith(`.${rule.sender}`)
}

/**
 * The list after the person marked a sender's message as spam, or as not spam. The newest decision replaces earlier
 * ones about that sender.
 */
export function decideSender(
  rules: readonly SenderRule[],
  message: { email: string; verified: boolean | undefined },
  spam: boolean,
  ownEmails: readonly string[],
  now: number
): SenderRule[] {
  const sender = senderScope(message.email, ownEmails)
  if (!sender) return [...rules]
  const address = clean(message.email)
  const earlier = rules.filter((r) => covers(r, address) || r.sender === sender)
  // One forgery does not lift a block the person put on the sender itself
  const blocked = earlier.some((r) => r.action === 'block' && !r.forgedOnly)
  const rule: SenderRule = {
    sender,
    action: spam ? 'block' : 'allow',
    ...(spam && message.verified === false && !blocked ? { forgedOnly: true } : {}),
    since: now
  }
  return [...rules.filter((r) => !earlier.includes(r)), rule].slice(-SENDER_RULES_MAX)
}

export function senderRuleChange(before: readonly SenderRule[], after: readonly SenderRule[]): SenderRuleChange {
  return { added: after.filter((r) => !before.includes(r)), removed: before.filter((r) => !after.includes(r)) }
}

// Whether two entries can be about the same mail: equal, or one within the other's domain
function overlap(a: string, b: string): boolean {
  if (a.includes('@') && b.includes('@')) return a === b
  const [x, y] = [domainOf(a), domainOf(b)]
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`)
}

/** Takes back a change, and leaves alone what was decided about the same sender since. */
export function undoSenderRuleChange(rules: readonly SenderRule[], change: SenderRuleChange): SenderRule[] {
  const undone = rules.filter((r) => change.added.some((a) => a.sender === r.sender && a.since === r.since))
  const kept = rules.filter((r) => !undone.includes(r))
  // Only what one of these replaced comes back: when it is gone, somebody decided about the sender again
  const back = change.removed.filter((r) => undone.some((u) => overlap(u.sender, r.sender)))
  return [...back.filter((r) => !kept.some((k) => k.sender === r.sender)), ...kept]
}

/** What the list says about a message: an address counts before a domain, and a sub-domain before its parent. */
function verdictOf(rules: readonly SenderRule[], email: string, verified: boolean | undefined): SenderRule | undefined {
  const address = clean(email)
  return rules
    .filter((r) => covers(r, address))
    .sort((a, b) => Number(b.sender.includes('@')) - Number(a.sender.includes('@')) || b.sender.length - a.sender.length)
    .find((r) => (r.action === 'allow' ? verified === true : !r.forgedOnly || verified === false))
}

export interface ArrivedMessage {
  id: string
  /** Names the message wherever it is filed (its Message-ID), so it is known again after a move */
  key: string
  email: string
  /** Whether the mail server vouched for the sender; undefined when nobody checked */
  verified: boolean | undefined
  receivedAt: number
  folderRole: string
  /** Sent by the person, or a draft */
  own: boolean
}

/**
 * Where a conversation with newly arrived mail belongs, by the person's list. Blocked mail goes to Junk, and mail the
 * server junked comes back when its sender is allowed and proven. Only the new messages (`moving`) go, and only when it
 * would be right for everybody who wrote in the conversation. `judged` are the messages this decided about: each is
 * decided once, so mail the person then files by hand stays there.
 */
export function sortArrivedMail(
  rules: readonly SenderRule[],
  messages: readonly ArrivedMessage[],
  wasJudged: (key: string) => boolean
): { moveTo?: 'junk' | 'inbox'; moving: string[]; judged: string[] } {
  const received = messages
    .filter((m) => !m.own)
    .map((m) => ({ ...m, rule: verdictOf(rules, m.email, m.verified) }))
  const fresh = received.filter((m) => m.rule && m.receivedAt >= m.rule.since && !wasJudged(m.key))
  const judged = fresh.map((m) => m.key)
  const idsOf = (folderRole: string, action: SenderRule['action']): string[] =>
    fresh.filter((m) => m.folderRole === folderRole && m.rule?.action === action).map((m) => m.id)
  const spam = idsOf('inbox', 'block')
  if (spam.length > 0 && received.every((m) => m.rule?.action === 'block')) return { moveTo: 'junk', moving: spam, judged }
  const wanted = idsOf('junk', 'allow')
  return wanted.length > 0 ? { moveTo: 'inbox', moving: wanted, judged } : { moving: [], judged }
}

// How many judged messages are remembered for each account
const JUDGED_MAX = 1000

/** The stored keys of judged messages (JSON), with more added. */
export function rememberJudged(stored: string | null | undefined, keys: readonly string[]): string {
  return JSON.stringify([...new Set([...judgedKeys(stored), ...keys])].slice(-JUDGED_MAX))
}

export function judgedKeys(stored: string | null | undefined): Set<string> {
  try {
    const list: unknown = JSON.parse(stored || '[]')
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string') : [])
  } catch {
    return new Set()
  }
}

/** What the list of senders says about one of them. */
export function senderRuleMeaning(rule: SenderRule): string {
  return rule.action === 'allow' ? 'Proven mail stays out of Junk' : rule.forgedOnly ? 'Forged mail goes to Junk' : 'Goes to Junk'
}

/** What the person reads after Spam or Not spam. */
export function spamNotice(spam: boolean, count: number, decided: readonly SenderRule[]): string {
  const moved = `Moved ${count === 1 ? 'conversation' : `${count} conversations`} to ${spam ? 'Junk' : 'Inbox'}`
  if (decided.length === 0) return `${moved}.`
  const who = decided.length === 1 ? decided[0].sender : `these ${decided.length} senders`
  if (!spam) return `${moved}. Mail proven to be from ${who} stays out of Junk.`
  if (decided.every((r) => r.forgedOnly)) return `${moved}. Mail that only pretends to be from ${who} goes there too.`
  return `${moved}. New mail from ${who} goes there too.`
}
