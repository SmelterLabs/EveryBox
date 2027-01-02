// Rules shared by the composer, the reader and search that need no screen and no device: what counts
// as a trusted picture sender, how a recipient field is completed, when a message can be scheduled,
// and what the search chips mean.

import { cleanEmailAddress, keptMessages, stripHiddenCharacters } from '@everybox/shared'

export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
export const ATTACHMENTS_MAX_COUNT = 10

export interface OutgoingAttachment {
  /** Where the picked file sits on this device */
  uri: string
  name: string
  mimeType: string
  size: number
}

export interface Snippet {
  id: string
  title: string
  shortcut: string
  body: string
}

export interface ContactSuggestion {
  email: string
  name: string
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const mb = bytes / (1024 * 1024)
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`
}

/** How much one message may carry: less for an account that sends straight from this device's memory. */
export function attachmentLimitBytes(provider: string | undefined): number {
  return provider === 'companion' ? ATTACHMENT_MAX_BYTES : 10 * 1024 * 1024
}

/** Why a set of picked files cannot be attached, or null when it can. */
export function attachmentLimitError(files: Array<{ size: number }>, maxBytes = ATTACHMENT_MAX_BYTES): string | null {
  if (files.length > ATTACHMENTS_MAX_COUNT) return `A message can carry up to ${ATTACHMENTS_MAX_COUNT} files.`
  const total = files.reduce((sum, f) => sum + (Number.isFinite(f.size) ? f.size : 0), 0)
  if (total > maxBytes) return `Attachments are limited to ${formatBytes(maxBytes)} in total.`
  return null
}

// ---- Trusted picture senders ------------------------------------------------------------------

/** An address or a whole domain, lower-cased; empty when the text is neither. */
export function normalizeTrustedSender(value: string): string {
  const v = (value || '').trim().toLowerCase()
  if (v.length > 254) return ''
  if (/^[^\s@<>,;"']+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return v
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return v
  return ''
}

/** True when pictures from this sender load without asking: the address or its domain is on the list. */
export function isTrustedImageSender(senderEmail: string | undefined, trusted: readonly string[]): boolean {
  const email = (senderEmail || '').trim().toLowerCase()
  const at = email.lastIndexOf('@')
  if (at <= 0) return false
  const domain = email.slice(at + 1)
  return trusted.some((entry) => {
    const t = entry.trim().toLowerCase()
    return t === email || t === domain
  })
}

/**
 * Whether trusting a sender can count for this message. Anyone can write a trusted address into From, so it
 * counts only when the receiving server vouched for it, and never in Junk or Trash.
 */
export function senderCanBeTrusted(message: { senderVerified?: boolean; folderRole?: string }): boolean {
  return message.senderVerified === true && message.folderRole !== 'junk' && message.folderRole !== 'trash'
}

/** True when remote images in a message should load automatically without a click-through banner. */
export function shouldAllowRemoteImages(options: {
  /** False until the saved settings have been read; nothing loads by itself before that */
  settingsLoaded: boolean
  blockRemoteImages: boolean
  shownOnce: boolean
  senderEmail?: string
  senderVerified?: boolean
  folderRole?: string
  trustedSenders: readonly string[]
}): boolean {
  if (options.shownOnce) return true
  if (!options.settingsLoaded) return false
  if (!options.blockRemoteImages) return true
  return senderCanBeTrusted(options) && isTrustedImageSender(options.senderEmail, options.trustedSenders)
}

/** Senders trusted or untrusted on this device that the desktop has not been told about yet. */
export type TrustedSenderChanges = Record<string, 'add' | 'remove'>

export function parseTrustedSenderChanges(raw: unknown): TrustedSenderChanges {
  const out: TrustedSenderChanges = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [sender, change] of Object.entries(raw as Record<string, unknown>)) {
    if (normalizeTrustedSender(sender) === sender && (change === 'add' || change === 'remove')) out[sender] = change
  }
  return out
}

export function mergeTrustedSenders(...lists: Array<readonly string[]>): string[] {
  const seen = new Set<string>()
  for (const list of lists) {
    for (const item of list) {
      const clean = normalizeTrustedSender(item)
      if (clean) seen.add(clean)
    }
  }
  return [...seen].sort()
}

// ---- Recipients -------------------------------------------------------------------------------

/** One address with nothing around it. Mail servers on the older rules take only plain ASCII ones (`asciiOnly`). */
export function isPlainAddress(address: string, asciiOnly = true): boolean {
  return (
    /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+$/.test(address) &&
    !/[\u0000-\u001f\u007f]/.test(address) &&
    (!asciiOnly || /^[\x21-\x7e]+$/.test(address))
  )
}

/**
 * What stands between the commas, semicolons and spaces of a recipient field. An invisible character comes
 * along when an address is pasted; left in, it would name another domain.
 */
export function recipientParts(fieldText: string): string[] {
  return fieldText
    .replace(/\ufeff/g, '') // counts as white space, so it would cut an address in two
    .split(/[,;\s]+/)
    .map((part) => stripHiddenCharacters(part).replace(/^<|>$/g, ''))
    .filter(Boolean)
}

/** The addresses in a recipient field, each cleaned the way stored ones are (an international domain in its xn-- form). */
export function recipientsIn(fieldText: string): string[] {
  return recipientParts(fieldText)
    .map((part) => cleanEmailAddress({ name: '', email: part }).email)
    .filter((email) => email.includes('@'))
}

/** Recipients a link filled in, one after the other, so none can sit out of sight behind white space. */
export function linkRecipients(param: string | string[] | undefined): string {
  return recipientsIn([param ?? []].flat().join(' ')).join(', ')
}

interface AnsweredMessage {
  folderRole?: string
  isSelf?: boolean
  fromName?: string
  fromEmail: string
  senderVerified?: boolean
  toAddresses?: ReadonlyArray<{ name?: string; email: string }>
  ccAddresses?: ReadonlyArray<{ name?: string; email: string }>
}

const isSameAddress = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Who an answer to a message goes to: its sender, or for the person's own message the people they wrote to.
 * Anyone can write the account's address into From, so that alone does not make a message theirs.
 */
export function answerRecipients(message: AnsweredMessage, accountEmail: string): Array<{ name?: string; email: string }> {
  if (message.isSelf || (message.senderVerified && isSameAddress(message.fromEmail, accountEmail))) {
    for (const people of [message.toAddresses, message.ccAddresses]) {
      const others = (people ?? []).filter((p) => p.email.trim() && !isSameAddress(p.email, accountEmail))
      if (others.length > 0) return others
    }
  }
  return message.fromEmail.trim() ? [{ name: message.fromName, email: message.fromEmail }] : []
}

/**
 * The message a reply answers: the newest from someone else, or the person's newest to someone else. The
 * account's own address counts as someone else only when there is neither, since any sender can write it into From.
 * A message in Trash is answered only when nothing else is left.
 */
export function messageToAnswer<T extends AnsweredMessage>(messages: readonly T[], accountEmail: string): T | undefined {
  const kept = keptMessages([...messages])
  const received = kept.filter((m) => !m.isSelf)
  const others = received.filter((m) => !isSameAddress(m.fromEmail, accountEmail))
  const written = kept.filter(
    (m) => m.isSelf && answerRecipients(m, accountEmail).some((p) => !isSameAddress(p.email, m.fromEmail))
  )
  return (
    others[others.length - 1] ?? written[written.length - 1] ?? received[received.length - 1] ?? kept[kept.length - 1]
  )
}

/** The domain a message was sent from, for showing beside the name its sender chose. */
export function sendingDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase()
}

/** A composer body as the person's own text and the quoted or forwarded message under it. */
export function splitQuotedText(body: string): { own: string; quoted: string } {
  const at = body.search(/^(?:On .* wrote:\n>|-{10} Forwarded message -{10}$)/m)
  if (at < 0) return { own: body, quoted: '' }
  const own = body.slice(0, at).trimEnd()
  return { own, quoted: body.slice(own.length) }
}

/** True when the person wrote nothing of their own; quoted mail alone does not count. */
export function isMessageEmpty(body: string): boolean {
  return splitQuotedText(body).own.replace(/[\s\u200b-\u200d\ufeff]+/g, '') === ''
}

// ---- Recipient autocomplete -------------------------------------------------------------------

/** The part of a recipient field still being typed: what follows the last comma or semicolon. */
export function activeRecipientToken(fieldText: string): string {
  const cut = Math.max(fieldText.lastIndexOf(','), fieldText.lastIndexOf(';'))
  return fieldText.slice(cut + 1).trim()
}

/** The addresses already entered in a field, lower-cased. */
export function enteredRecipients(fieldText: string): string[] {
  return fieldText
    .split(/[,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.includes('@'))
}

/** Replaces what is being typed with the chosen address, ready for the next one. */
export function completeRecipient(fieldText: string, email: string): string {
  const cut = Math.max(fieldText.lastIndexOf(','), fieldText.lastIndexOf(';'))
  const kept = fieldText
    .slice(0, cut + 1)
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return [...kept, email].join(', ') + ', '
}

/**
 * The people to offer for what is being typed: matches on name or address, best known first, without
 * anyone already in the field or the sending account itself.
 */
export function rankContactSuggestions(
  token: string,
  sources: Array<readonly ContactSuggestion[]>,
  exclude: readonly string[],
  limit = 5
): ContactSuggestion[] {
  const needle = token.trim().toLowerCase()
  if (needle.length < 1) return []
  const skip = new Set(exclude.map((e) => e.trim().toLowerCase()))
  const seen = new Map<string, ContactSuggestion & { rank: number }>()
  let order = 0
  for (const list of sources) {
    for (const c of list) {
      const email = (c.email || '').trim().toLowerCase()
      order += 1
      if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(email) || skip.has(email)) continue
      const name = (c.name || '').trim()
      const nameLower = name.toLowerCase()
      const starts =
        email.startsWith(needle) || nameLower.startsWith(needle) || nameLower.split(/\s+/).some((w) => w.startsWith(needle))
      if (!starts && !email.includes(needle) && !nameLower.includes(needle)) continue
      const existing = seen.get(email)
      if (existing) {
        if (!existing.name && name) existing.name = name
        continue
      }
      // A match at the start of a name or address beats one in the middle; earlier sources and rows win ties
      seen.set(email, { email, name: name && nameLower !== email ? name : '', rank: (starts ? 0 : 1_000_000) + order })
    }
  }
  return [...seen.values()]
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(({ email, name }) => ({ email, name }))
}

// ---- Scheduled send ---------------------------------------------------------------------------

export interface SchedulePreset {
  key: string
  label: string
  at: number
}

function atHour(base: Date, addDays: number, hour: number): number {
  const d = new Date(base)
  d.setDate(d.getDate() + addDays)
  d.setHours(hour, 0, 0, 0)
  return d.getTime()
}

/** The quick choices offered for "send later", none of them in the past. */
export function schedulePresets(now: number): SchedulePreset[] {
  const base = new Date(now)
  const hour = base.getHours()
  const presets: SchedulePreset[] = []
  if (hour < 12) presets.push({ key: 'afternoon', label: 'This afternoon', at: atHour(base, 0, 13) })
  if (hour < 17) presets.push({ key: 'evening', label: 'This evening', at: atHour(base, 0, 18) })
  presets.push({ key: 'tomorrow-am', label: 'Tomorrow morning', at: atHour(base, 1, 8) })
  presets.push({ key: 'tomorrow-pm', label: 'Tomorrow afternoon', at: atHour(base, 1, 13) })
  // Next Monday: the coming one, or the one after when today is Monday
  const daysToMonday = ((8 - base.getDay()) % 7) || 7
  if (daysToMonday > 1) presets.push({ key: 'monday', label: 'Monday morning', at: atHour(base, daysToMonday, 8) })
  return presets
}

export const SCHEDULE_MIN_LEAD_MS = 2 * 60_000
export const SCHEDULE_MAX_LEAD_MS = 365 * 86_400_000

/** Why a time cannot be used for a scheduled send, or null when it can. */
export function scheduleTimeError(at: number, now: number): string | null {
  if (!Number.isFinite(at)) return 'Pick a time.'
  if (at < now + SCHEDULE_MIN_LEAD_MS) return 'Pick a time a few minutes from now or later.'
  if (at > now + SCHEDULE_MAX_LEAD_MS) return 'Pick a time within the next year.'
  return null
}

export function formatScheduleLabel(at: number, now: number): string {
  const d = new Date(at)
  const today = new Date(now)
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round((dayStart(d) - dayStart(today)) / 86_400_000)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (diffDays === 0) return `Today, ${time}`
  if (diffDays === 1) return `Tomorrow, ${time}`
  const day = d.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  })
  return `${day}, ${time}`
}

// ---- Snippets ---------------------------------------------------------------------------------

export const SNIPPET_TITLE_MAX = 120
export const SNIPPET_BODY_MAX = 20_000

export function snippetError(s: { title: string; body: string }): string | null {
  if (!s.title.trim()) return 'Give the snippet a name.'
  if (!s.body.trim()) return 'Add the text this snippet inserts.'
  if (s.title.trim().length > SNIPPET_TITLE_MAX) return 'That name is too long.'
  if (s.body.length > SNIPPET_BODY_MAX) return 'That snippet is too long.'
  return null
}

export function parseSnippets(raw: unknown): Snippet[] {
  if (!Array.isArray(raw)) return []
  const out: Snippet[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    if (typeof s.id !== 'string' || !s.id || typeof s.title !== 'string' || typeof s.body !== 'string') continue
    out.push({ id: s.id, title: s.title, shortcut: typeof s.shortcut === 'string' ? s.shortcut : '', body: s.body })
  }
  return out.sort((a, b) => a.title.localeCompare(b.title))
}

/** Puts a snippet where the cursor is, with a blank line before it when it follows other text. */
export function insertAtCursor(
  body: string,
  insert: string,
  selection?: { start: number; end: number }
): { text: string; cursor: number } {
  const start = Math.max(0, Math.min(selection?.start ?? body.length, body.length))
  const end = Math.max(start, Math.min(selection?.end ?? start, body.length))
  const before = body.slice(0, start)
  const after = body.slice(end)
  const lead = before.length === 0 || before.endsWith('\n') ? '' : '\n'
  const text = `${before}${lead}${insert}${after}`
  return { text, cursor: before.length + lead.length + insert.length }
}

// ---- Search chips -----------------------------------------------------------------------------

export type SearchDateRange = 'any' | 'week' | 'month' | 'quarter' | 'year'

export interface SearchFilters {
  /** A folder role ("inbox", "sent", …) or the name of a folder the person made; empty for any */
  folder: string
  dateRange: SearchDateRange
  hasAttachment: boolean
  /** Part of a sender's name or address */
  from: string
  /** One account, or "all" */
  accountId: string
}

export const EMPTY_SEARCH_FILTERS: SearchFilters = {
  folder: '',
  dateRange: 'any',
  hasAttachment: false,
  from: '',
  accountId: 'all'
}

export const DATE_RANGE_OPTIONS: Array<{ key: SearchDateRange; label: string; days: number }> = [
  { key: 'any', label: 'Any time', days: 0 },
  { key: 'week', label: 'Last 7 days', days: 7 },
  { key: 'month', label: 'Last 30 days', days: 30 },
  { key: 'quarter', label: 'Last 90 days', days: 90 },
  { key: 'year', label: 'Last 12 months', days: 365 }
]

export function dateRangeStart(range: SearchDateRange, now: number): number | undefined {
  const days = DATE_RANGE_OPTIONS.find((o) => o.key === range)?.days ?? 0
  return days > 0 ? now - days * 86_400_000 : undefined
}

export function activeFilterCount(f: SearchFilters): number {
  return (
    (f.folder ? 1 : 0) +
    (f.dateRange !== 'any' ? 1 : 0) +
    (f.hasAttachment ? 1 : 0) +
    (f.from.trim() ? 1 : 0) +
    (f.accountId !== 'all' ? 1 : 0)
  )
}

/** What the chips ask the desktop for; the account is sent separately. */
export function bridgeSearchFilters(f: SearchFilters, now: number): Record<string, unknown> {
  const after = dateRangeStart(f.dateRange, now)
  return {
    ...(f.folder ? { folder: f.folder } : {}),
    ...(f.hasAttachment ? { hasAttachment: true } : {}),
    ...(f.from.trim() ? { from: f.from.trim() } : {}),
    ...(after !== undefined ? { after } : {})
  }
}

/** Whether one conversation on this device passes the chips. */
export function matchesSearchFilters(
  thread: {
    accountId: string
    folderRole: string
    folderName?: string | null
    hasAttachments?: boolean
    lastMessageAt: number
    latestFrom: { name: string; email: string }
    senders?: Array<{ name: string; email: string }>
  },
  f: SearchFilters,
  now: number
): boolean {
  if (f.accountId !== 'all' && thread.accountId !== f.accountId) return false
  if (f.hasAttachment && !thread.hasAttachments) return false
  const after = dateRangeStart(f.dateRange, now)
  if (after !== undefined && thread.lastMessageAt < after) return false
  if (f.folder) {
    const want = f.folder.toLowerCase()
    const role = (thread.folderRole || '').toLowerCase()
    const name = (thread.folderName || '').toLowerCase()
    if (role !== want && name !== want) return false
  }
  const from = f.from.trim().toLowerCase()
  if (from) {
    const people = [thread.latestFrom, ...(thread.senders || [])]
    if (!people.some((p) => `${p.name} ${p.email}`.toLowerCase().includes(from))) return false
  }
  return true
}

// ---- Messages that did not go out ----------------------------------------------------------------

/**
 * Said by the desktop, the mail engine and `confirmSend` when a connection broke after a message was handed over.
 * Such a message is never sent again by itself or by "Try again".
 */
export function mayHaveBeenSent(error: string): boolean {
  return /may have been sent/i.test(error)
}

/** Why a message did not go out, in plain words, from the error it failed with. */
export function sendFailureReason(error: string): string {
  if (mayHaveBeenSent(error)) {
    return 'The connection broke before the mail server confirmed this message, so it may have been sent. Look in Sent before you send it again.'
  }
  if (/\bfile\b.*(?:isn't readable|not readable|does not exist)|no such file|ENOENT|FileNotFound/i.test(error)) {
    return 'A file attached to it is no longer on this device. Edit the message and attach the file again.'
  }
  if (/session expired|reconnect this account|authentication ?failed|invalid_grant|\b(?:401|535)\b/i.test(error)) {
    return 'The mail service did not accept the sign-in. Reconnect the account in Settings, then try again.'
  }
  if (/network request failed|couldn't connect|could not connect|unknown smtp host|unable to resolve host|timed? ?out/i.test(error)) {
    return 'The mail service could not be reached. Check the connection, then try again.'
  }
  if (/not a single valid email address|invalid addresses/i.test(error)) {
    return 'The mail service does not accept one of the addresses. Edit the message and check who it goes to.'
  }
  const refused = /\b(Gmail|Graph)\b[^:]*?\b(\d{3})\b/.exec(error)
  if (refused) return `${refused[1] === 'Gmail' ? 'Google' : 'Microsoft'} did not accept the message (error ${refused[2]}).`
  // What the mail engine wraps around an error is of no use to the person
  return error.replace(/^[\s\S]*Caused by: (?:[\w.$]+: )?/, '').trim() || 'The mail service did not say why.'
}

// ---- Synced server drafts ---------------------------------------------------------------------

export interface SourceDraftRef {
  /** Mobile thread ID (`${accountId}::${remoteOrDesktopThreadId}`). */
  threadId: string
  /** Mobile message ID (`${accountId}|${remoteOrDesktopMessageId}`). */
  messageId: string
  /** True when the synced draft's original rich HTML & inline images should be kept as-is. */
  preserveHtml?: boolean
  /** Attachment IDs from the synced draft that should still be sent. */
  keepAttachmentIds?: string[]
  /**
   * The same files by their place among the draft's attachments, for accounts signed in on this device, whose
   * attachments have no lasting ids. Missing on a message queued by an older version of the app.
   */
  keepAttachments?: Array<{ index: number; filename: string; size?: number }>
}

/**
 * Why a saved draft cannot go out from this account with the files and formatting it promises, or null when
 * it can. Only Google accounts and accounts synced through the desktop can send them.
 */
export function draftSendProblem(
  account: { id: string; provider?: string },
  draft: SourceDraftRef,
  pickedBytes = 0
): string | null {
  const files = draft.keepAttachments ?? []
  if (files.length === 0 && !draft.preserveHtml) return null
  if (!draft.messageId.startsWith(`${account.id}|`)) {
    return 'The files and formatting of a saved draft can only be sent from the account the draft is in. Switch back to that account to send it.'
  }
  if (account.provider === 'companion') return null
  if (account.provider !== 'gmail') {
    return files.length > 0
      ? 'This account cannot send the files on a saved draft from this device. Send the draft from your computer, or remove the files to send it without them; they are then deleted with the draft.'
      : 'This account cannot send the formatting of a saved draft from this device. Send the draft from your computer, or edit the text to send it as plain text.'
  }
  const limit = attachmentLimitBytes(account.provider)
  return files.reduce((sum, f) => sum + (f.size ?? 0), pickedBytes) > limit
    ? `This account can send up to ${formatBytes(limit)} of files from this device. Send the draft from your computer, or remove some files.`
    : null
}

/**
 * Whether sending a saved draft unchanged has formatting to keep. Accounts that send plain text from this device
 * lose nothing of a draft that is only paragraphs.
 */
export function draftKeepsHtml(provider: string | undefined, bodyHtml: string | undefined): boolean {
  return provider === 'gmail' || provider === 'companion' ? Boolean(bodyHtml?.trim()) : hasRichHtmlDraft(bodyHtml)
}

/** Finds the latest unsent draft message in a conversation, if any. */
export function findDraftMessage<T extends { folderRole?: string }>(
  threadFolderRole: string,
  messages: readonly T[]
): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].folderRole === 'drafts') return messages[i]
  }
  return threadFolderRole === 'drafts' && messages.length > 0 ? messages[messages.length - 1] : undefined
}

/** Strips mobile account prefixes to recover Desktop thread and message IDs for `/send`. */
export function extractCompanionDraftIds(
  accountId: string,
  threadId: string,
  messageId: string
): { desktopThreadId: string; desktopMessageId: string } {
  const threadPrefix = `${accountId}::`
  const msgPrefix = `${accountId}|`
  const desktopThreadId = threadId.startsWith(threadPrefix)
    ? threadId.slice(threadPrefix.length)
    : threadId.includes('::')
      ? threadId.slice(threadId.indexOf('::') + 2)
      : threadId
  const desktopMessageId = messageId.startsWith(msgPrefix) ? messageId.slice(msgPrefix.length) : messageId
  return { desktopThreadId, desktopMessageId }
}

/** True when a draft carries rich HTML formatting or inline images beyond plain paragraphs. */
export function hasRichHtmlDraft(bodyHtml: string | undefined): boolean {
  const raw = (bodyHtml || '').trim()
  if (!raw) return false
  return (
    /<(?:img|table|thead|tbody|tr|td|th|style|h[1-6]|ul|ol|li|blockquote|a|hr|font)\b/i.test(raw) ||
    /\bstyle\s*=/i.test(raw)
  )
}

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward'

/**
 * Builds the initial composer body while preserving quoted reply or forwarded text
 * whenever Quick Reply or an AI Draft expands into the full composer.
 */
export function buildInitialComposeBody(opts: {
  mode: ComposeMode
  existingDraftBody?: string | null
  sourceDraftBody?: string | null
  offeredBody?: string | null
  paramBody?: string | null
  quotedBody?: string
  forwardedBody?: string
}): string {
  if (opts.existingDraftBody !== undefined && opts.existingDraftBody !== null) {
    return opts.existingDraftBody
  }
  if (opts.sourceDraftBody !== undefined && opts.sourceDraftBody !== null) {
    return opts.sourceDraftBody
  }
  const prefill = opts.offeredBody || opts.paramBody || ''
  if (opts.mode === 'forward') {
    const forwarded = opts.forwardedBody || ''
    if (!forwarded) return prefill
    return prefill.trim() ? `${prefill.trimEnd()}${forwarded}` : forwarded
  }
  if (opts.mode === 'reply' || opts.mode === 'replyAll') {
    const quoted = opts.quotedBody || ''
    if (!quoted) return prefill
    return prefill.trim() ? `${prefill.trimEnd()}${quoted}` : quoted
  }
  return prefill
}

/**
 * Derives outgoing reply headers and Gmail/companion thread linkage for a composer send.
 * Forwards never carry In-Reply-To, References, or gmailThreadId.
 */
export function composeReplyHeaders(opts: {
  mode: ComposeMode
  activeAccountId: string
  existingDraftInReplyTo?: string | null
  existingDraftReferences?: string | null
  sourceDraftIsReply?: boolean
  sourceDraftThread?: { id: string; accountId: string } | null
  latestSourceExternalMessageId?: string | null
  replyThread?: { id: string; accountId: string } | null
  latestReplyMessageId?: string | null
}): { inReplyTo?: string; references?: string; gmailThreadId?: string } {
  if (opts.mode === 'forward') {
    return { inReplyTo: undefined, references: undefined, gmailThreadId: undefined }
  }
  const isReply = opts.mode === 'reply' || opts.mode === 'replyAll' || Boolean(opts.sourceDraftIsReply)
  const inReplyTo = isReply
    ? opts.existingDraftInReplyTo ||
      opts.latestSourceExternalMessageId ||
      opts.latestReplyMessageId ||
      undefined
    : undefined
  const references = isReply
    ? opts.existingDraftReferences || inReplyTo || undefined
    : undefined

  let gmailThreadId: string | undefined
  if (isReply) {
    const threadForLink =
      opts.sourceDraftIsReply && opts.sourceDraftThread ? opts.sourceDraftThread : opts.replyThread
    if (threadForLink && threadForLink.accountId === opts.activeAccountId) {
      const sep = threadForLink.id.indexOf('::')
      if (sep >= 0) {
        const raw = threadForLink.id.slice(sep + 2).trim()
        if (raw) gmailThreadId = raw
      }
    }
  }

  return { inReplyTo, references, gmailThreadId }
}
