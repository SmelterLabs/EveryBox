import type { OutgoingAttachment, SourceDraftRef } from './composeLogic'

// What a screen inside the app hands to the composer it opens: the account to start from, and text or files
// it has ready. It is kept in memory and never travels in the route, because any app, web page or email can open
// the composer with route params: none of those may pick the sending account, and text they bring is
// marked as filled in from a link.

const HANDOFF_LIFETIME_MS = 10_000

export interface ComposeHandoff {
  accountId?: string
  body?: string
  /** Files already picked for the message */
  attachments?: OutgoingAttachment[]
  /** Which files of the saved draft it was made from are still wanted; all of them when left out */
  keepAttachments?: SourceDraftRef['keepAttachments']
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
  const { at: _at, ...offer } = offered
  return offer
}
