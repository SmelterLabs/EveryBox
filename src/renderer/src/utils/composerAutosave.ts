import type { ComposerAttachment } from '../../../shared/types'
import type { QuotedMessageContext } from '../store/useAppStore'

export interface AutosaveSnapshotInput {
  accountId: string
  toChips: string[]
  ccChips: string[]
  bccChips: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  attachments?: ComposerAttachment[]
  quotedMessage?: QuotedMessageContext
  restoredQuotedHtml?: string
}

export interface SaveComposerAutosavePayload {
  draftKey: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyHtml: string
  bodyText: string
  attachments?: ComposerAttachment[]
  quotedMessageJson?: string
  quotedMessageUnchanged?: boolean
  quotedMessageHash?: string
}

export interface SaveComposerAutosaveResult {
  ok: boolean
  id?: string
  updatedAt?: number
  needsFullQuote?: boolean
  error?: string
}

interface MemoizedQuote {
  json: string
  hash: string
}

// Memoizes serialization + hash by immutable QuotedMessageContext object reference so
// subsequent typing pauses never re-stringify multi-MB quoted inline photos.
const quoteObjCache = new WeakMap<object, Map<string, MemoizedQuote>>()
let lastRestoredOnly: { html: string; memo: MemoizedQuote } | null = null

// Tracks the last confirmed quoted hash stored in SQLite for `${accountId}\0${draftKey}`.
const confirmedQuoteHashByAccountAndKey = new Map<string, string>()

function cacheKey(accountId: string, draftKey: string): string {
  return `${accountId}\0${draftKey}`
}

/** Fast deterministic dual-32-bit FNV-1a fingerprint paired with string length. */
export function hashQuotedPayload(str: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${str.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

export function serializeQuotedPayloadMemoized(
  quotedMessage?: QuotedMessageContext,
  restoredQuotedHtml?: string
): MemoizedQuote | null {
  const restored = restoredQuotedHtml || ''
  if (!quotedMessage && !restored) return null

  if (quotedMessage) {
    let byRestored = quoteObjCache.get(quotedMessage)
    if (!byRestored) {
      byRestored = new Map()
      quoteObjCache.set(quotedMessage, byRestored)
    }
    const hit = byRestored.get(restored)
    if (hit) return hit
    const json = restored
      ? JSON.stringify({ quotedMessage, restoredQuotedHtml: restored })
      : JSON.stringify(quotedMessage)
    const memo: MemoizedQuote = { json, hash: hashQuotedPayload(json) }
    byRestored.set(restored, memo)
    return memo
  }

  if (lastRestoredOnly && lastRestoredOnly.html === restored) {
    return lastRestoredOnly.memo
  }
  const json = JSON.stringify({ quotedMessage: undefined, restoredQuotedHtml: restored })
  const memo: MemoizedQuote = { json, hash: hashQuotedPayload(json) }
  lastRestoredOnly = { html: restored, memo }
  return memo
}

export function clearConfirmedAutosaveQuote(draftKey: string, accountId?: string): void {
  if (accountId) {
    confirmedQuoteHashByAccountAndKey.delete(cacheKey(accountId, draftKey))
    return
  }
  const suffix = `\0${draftKey}`
  for (const k of Array.from(confirmedQuoteHashByAccountAndKey.keys())) {
    if (k.endsWith(suffix)) confirmedQuoteHashByAccountAndKey.delete(k)
  }
}

export function resetConfirmedAutosaveQuotes(): void {
  confirmedQuoteHashByAccountAndKey.clear()
  lastRestoredOnly = null
}

/**
 * Persists a composer autosave over IPC, omitting unchanged multi-MB quoted HTML after the
 * first confirmed save for `(accountId, draftKey)`. Automatically retries with the full quoted
 * payload if main reports `needsFullQuote: true`, and clears confirmation on failure so the
 * next typing pause always resends the full quote safely.
 */
export async function saveComposerAutosaveOptimized(
  draftKey: string,
  snap: AutosaveSnapshotInput,
  saveFn?: (input: SaveComposerAutosavePayload) => Promise<SaveComposerAutosaveResult>
): Promise<SaveComposerAutosaveResult | null> {
  if (!snap.accountId || !saveFn) return null

  const quoted = serializeQuotedPayloadMemoized(snap.quotedMessage, snap.restoredQuotedHtml)
  const key = cacheKey(snap.accountId, draftKey)
  const canOmitQuote = Boolean(quoted && confirmedQuoteHashByAccountAndKey.get(key) === quoted.hash)

  const basePayload: SaveComposerAutosavePayload = {
    draftKey,
    accountId: snap.accountId,
    to: snap.toChips,
    cc: snap.ccChips,
    bcc: snap.bccChips,
    subject: snap.subject,
    bodyHtml: snap.bodyHtml,
    bodyText: snap.bodyText,
    attachments: snap.attachments || []
  }

  const firstPayload: SaveComposerAutosavePayload = quoted
    ? canOmitQuote
      ? { ...basePayload, quotedMessageUnchanged: true, quotedMessageHash: quoted.hash }
      : { ...basePayload, quotedMessageJson: quoted.json, quotedMessageHash: quoted.hash }
    : basePayload

  try {
    const res = await saveFn(firstPayload)
    if (res?.ok) {
      if (quoted) confirmedQuoteHashByAccountAndKey.set(key, quoted.hash)
      else confirmedQuoteHashByAccountAndKey.delete(key)
      return res
    }
    if (res?.needsFullQuote && quoted && canOmitQuote) {
      confirmedQuoteHashByAccountAndKey.delete(key)
      const retryRes = await saveFn({
        ...basePayload,
        quotedMessageJson: quoted.json,
        quotedMessageHash: quoted.hash
      })
      if (retryRes?.ok) {
        confirmedQuoteHashByAccountAndKey.set(key, quoted.hash)
      }
      return retryRes
    }
    confirmedQuoteHashByAccountAndKey.delete(key)
    return res
  } catch {
    confirmedQuoteHashByAccountAndKey.delete(key)
    return null
  }
}
