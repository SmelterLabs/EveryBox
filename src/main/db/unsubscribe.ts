interface UnsubscribeSource {
  from?: { email?: string }
  date: number
  isSent: boolean
  isDraft?: boolean
  folderRole?: string
  senderVerified?: boolean
  unsubscribeUrl?: string
  unsubscribeMailto?: string
}

const senderOf = (m: UnsubscribeSource): string => (m.from?.email || '').trim().toLowerCase()

/**
 * The message whose List-Unsubscribe header speaks for a sender. Anyone can write a From line, so mail
 * in Junk or Trash never does, and once a server has confirmed the sender on some of their messages,
 * only confirmed ones do.
 */
export function unsubscribeMessageOf<T extends UnsubscribeSource>(messages: T[], sender: string): T | undefined {
  const theirs = messages.filter((m) => senderOf(m) === sender && m.folderRole !== 'junk' && m.folderRole !== 'trash')
  const trusted = theirs.some((m) => m.senderVerified) ? theirs.filter((m) => m.senderVerified) : theirs
  return trusted.filter((m) => m.unsubscribeUrl || m.unsubscribeMailto).sort((a, b) => b.date - a.date)[0]
}

/** The same for a conversation: its latest received message says whose link it is, never another one that joined. */
export function threadUnsubscribeMessage<T extends UnsubscribeSource>(messages: T[]): T | undefined {
  const received = messages.filter((m) => !m.isSent && !m.isDraft)
  const kept = received.filter((m) => m.folderRole !== 'junk' && m.folderRole !== 'trash')
  const latest = [...(kept.length > 0 ? kept : received)].sort((a, b) => b.date - a.date)[0]
  return latest && unsubscribeMessageOf(messages, senderOf(latest))
}
