// Blue is left out: it marks the person's own messages
const PERSON_HUES = ['#8b5cf6', '#0d9488', '#db2777', '#b45309', '#4d7c0f', '#c2410c', '#0891b2', '#9333ea']

/**
 * A color for everyone in a conversation, by lower-case address. `senders` is oldest first and leaves
 * out the person's own messages, so someone new never changes the others' colors.
 */
export function personHues(senders: string[]): Map<string, string> {
  const hues = new Map<string, string>()
  for (const sender of senders) {
    const email = sender.toLowerCase()
    if (!hues.has(email)) hues.set(email, PERSON_HUES[hues.size % PERSON_HUES.length])
  }
  return hues
}
