import { extractReferencedCidIds, replaceCidImagesInHtml } from '@everybox/shared'
import { getMessageRemoteRef, type StoredAccount } from '../db/mobileDatabase'
import { companionResolveInlineImages } from './companionClient'
import { fetchGmailInlineImages } from './gmailRest'
import { fetchMicrosoftInlineImages } from './graphDelta'

export interface InlineImageMessageInput {
  id: string
  bodyHtml?: string
}

export interface ResolvedInlineImageMessage {
  id: string
  bodyHtml: string
}

function remoteMessageIdFor(accountId: string, messageId: string): string {
  try {
    const ref = getMessageRemoteRef(messageId)
    if (ref?.remoteId) return ref.remoteId
  } catch {
    // Allow fallback in unit tests or before DB lookup
  }
  const prefix = `${accountId}|`
  return messageId.startsWith(prefix) ? messageId.slice(prefix.length) : messageId
}

/**
 * Resolves unresolved `cid:` inline raster images for a thread on both paired companion
 * accounts and direct Gmail / Microsoft accounts.
 */
export async function resolveInlineImagesForThread(
  account: StoredAccount,
  threadId: string,
  messages: ReadonlyArray<InlineImageMessageInput>
): Promise<ResolvedInlineImageMessage[]> {
  const unresolved = messages.filter((m) => Boolean(m.bodyHtml && /cid:/i.test(m.bodyHtml)))
  if (unresolved.length === 0) return []

  if (account.provider === 'companion') {
    const sep = threadId.indexOf('::')
    const desktopThreadId = sep >= 0 ? threadId.slice(sep + 2) : threadId
    if (!desktopThreadId) return []
    const resolved = await companionResolveInlineImages(account, desktopThreadId)
    const out: ResolvedInlineImageMessage[] = []
    for (const item of resolved) {
      if (!item.bodyHtml) continue
      const match = unresolved.find((m) => m.id === `${account.id}|${item.id}` || m.id === item.id)
      if (match && match.bodyHtml !== item.bodyHtml) {
        out.push({ id: match.id, bodyHtml: item.bodyHtml })
      }
    }
    return out
  }

  if (account.provider === 'gmail' || account.provider === 'microsoft') {
    const out: ResolvedInlineImageMessage[] = []
    for (const msg of unresolved) {
      if (!msg.bodyHtml) continue
      const referenced = extractReferencedCidIds(msg.bodyHtml)
      if (referenced.size === 0) continue
      const remoteId = remoteMessageIdFor(account.id, msg.id)
      if (!remoteId) continue
      const cidDataUrls =
        account.provider === 'gmail'
          ? await fetchGmailInlineImages(account.id, remoteId, referenced)
          : await fetchMicrosoftInlineImages(account.id, remoteId, referenced)
      if (cidDataUrls.size === 0) continue
      const { html, replacedCount } = replaceCidImagesInHtml(msg.bodyHtml, cidDataUrls)
      if (replacedCount > 0 && html !== msg.bodyHtml) {
        out.push({ id: msg.id, bodyHtml: html })
      }
    }
    return out
  }

  return []
}

/**
 * Coordinates on-demand `cid:` inline image fetches across tablet thread switches and re-renders.
 *
 * Unlike a single Set mutated before completion with an effect-level `cancelled` flag, this
 * tracker keeps `inFlight` and `completed` separate:
 * - Switching threads or re-rendering mid-flight never permanently poisons the thread key.
 * - Resolved HTML is persisted to storage even if the user switched threads mid-flight, so
 *   reopening the thread renders images immediately.
 * - Errors clear `inFlight` without marking `completed`, so a retry runs next time.
 */
export class InlineImageFetchTracker {
  private readonly inFlight = new Set<string>()
  private readonly completed = new Set<string>()
  private activeThreadId: string | null = null
  private mounted = true

  setActiveThread(threadId: string | null): void {
    this.activeThreadId = threadId
  }

  unmount(): void {
    this.mounted = false
  }

  request(opts: {
    threadId: string
    messageIds: ReadonlyArray<string>
    fetch: () => Promise<ResolvedInlineImageMessage[]>
    persist: (messageId: string, bodyHtml: string) => void
    onVisibleUpdate: () => void
  }): boolean {
    if (opts.messageIds.length === 0) return false
    const key = `${opts.threadId}:${opts.messageIds.join(',')}`
    if (this.completed.has(key) || this.inFlight.has(key)) return false

    this.inFlight.add(key)
    const targetThreadId = opts.threadId
    void opts
      .fetch()
      .then((resolved) => {
        let changed = false
        for (const item of resolved) {
          opts.persist(item.id, item.bodyHtml)
          changed = true
        }
        this.completed.add(key)
        if (changed && this.mounted && this.activeThreadId === targetThreadId) {
          opts.onVisibleUpdate()
        }
      })
      .catch(() => {
        // Leave out of `completed` so reopening or re-syncing this thread retries cleanly
      })
      .finally(() => {
        this.inFlight.delete(key)
      })
    return true
  }
}
