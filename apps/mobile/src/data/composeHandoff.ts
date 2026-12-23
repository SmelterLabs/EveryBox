// What a screen inside the app hands to the composer it opens: the account to start from and text it has
// ready. It is kept in memory and never travels in the route, because any app, web page or email can open
// the composer with route params: none of those may pick the sending account, and text they bring is
// marked as filled in from a link.

const HANDOFF_LIFETIME_MS = 10_000

export interface ComposeHandoff {
  accountId?: string
  body?: string
}

let pending: (ComposeHandoff & { at: number }) | null = null

/** Called just before opening the composer from inside the app. */
export function offerCompose(offer: ComposeHandoff, now: number = Date.now()): void {
  pending = { ...offer, at: now }
}

/**
 * What the app handed over, once. It is cleared when read, and ignored when it is older than a few
 * seconds, so a composer opened later by a link never inherits it.
 */
export function takeCompose(now: number = Date.now()): ComposeHandoff {
  const offered = pending
  pending = null
  if (!offered || now - offered.at > HANDOFF_LIFETIME_MS || now < offered.at) return {}
  return { accountId: offered.accountId, body: offered.body }
}
