import { findBareHttpsLinks } from '@everybox/shared'
import { linkToOpen } from './emailDocument'

// Every link is a text element of its own, and a sender decides how many there are:
// addresses after this many stay ordinary text
const MAX_LINKS = 500

export interface TextPart {
  text: string
  /** Set when a tap on this part opens an address */
  href?: string
}

/** A plain-text body cut into ordinary text and web addresses; joined, the parts are the body again. */
export function splitTextLinks(body: string): TextPart[] {
  const parts: TextPart[] = []
  let done = 0
  for (const { start, end, href } of findBareHttpsLinks(body, MAX_LINKS)) {
    if (!linkToOpen(href)) continue
    if (start > done) parts.push({ text: body.slice(done, start) })
    parts.push({ text: body.slice(start, end), href })
    done = end
  }
  if (done < body.length) parts.push({ text: body.slice(done) })
  return parts
}
