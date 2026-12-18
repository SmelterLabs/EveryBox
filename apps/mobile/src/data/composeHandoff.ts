// A screen inside the app can ask the composer to start from a given account. The request is kept
// in memory and never travels in the route, because any app, web page or email can open the
// composer with route params and none of those may pick the sending account.

const HANDOFF_LIFETIME_MS = 10_000

let pending: { accountId: string; at: number } | null = null

/** Called just before opening the composer from inside the app. */
export function offerComposeAccount(accountId: string, now: number = Date.now()): void {
  pending = { accountId, at: now }
}

/**
 * The account the app asked for, once. It is cleared when read, and ignored when it is older than
 * a few seconds, so a composer opened later by a link never inherits it.
 */
export function takeComposeAccount(now: number = Date.now()): string | null {
  const offered = pending
  pending = null
  if (!offered || now - offered.at > HANDOFF_LIFETIME_MS || now < offered.at) return null
  return offered.accountId
}
