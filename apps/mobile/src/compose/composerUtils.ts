import { cleanHeaderValue, isValidSingleEmail } from '../sync/mimeMessage'

export type LocalDraftMode = 'New Message' | 'Reply' | 'Reply All' | 'Forward'

export interface LocalDraft {
  id: string
  accountId: string
  threadId?: string | null
  mode: LocalDraftMode
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  quotedText: string
  quotedPreview: string
  inReplyTo: string
  updatedAt: number
}

export interface RecipientValidationResult {
  valid: boolean
  to: string[]
  cc: string[]
  bcc: string[]
  invalidEmails: string[]
  firstInvalidField?: 'to' | 'cc' | 'bcc'
  errorMessage?: string
}

export interface ComposeThreadParticipantMessage {
  fromName: string
  fromEmail: string
  toLabel?: string
  dateLabel?: string
  timeLabel?: string
  snippet?: string
  body?: string
  isSelf?: boolean
  messageIdHeader?: string
}

export interface ComposeThreadSource {
  id: string
  accountId: string
  accountEmail: string
  subject: string
  snippet?: string
  latestFrom: { name: string; email: string }
  dateLabel?: string
  timeLabel?: string
  messages: ComposeThreadParticipantMessage[]
}

const EXTRACT_EMAIL_REGEX =
  /[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\.]+(?:\.[^\s@<>()[\],;:"\\.]+)+/g

export function parseRecipientTokens(raw: string): string[] {
  if (!raw) return []
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ')
  const rawParts = cleaned
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  const out: string[] = []
  for (const part of rawParts) {
    if (part.startsWith('<') && part.endsWith('>') && part.length > 2) {
      const inner = part.slice(1, -1).trim()
      if (isValidSingleEmail(inner)) {
        out.push(inner)
        continue
      }
    }
    const cleanPart = cleanHeaderValue(part)
    if (cleanPart) out.push(cleanPart)
  }
  return out
}

export function dedupeRecipients(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const cleaned = cleanHeaderValue(item)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out
}

export function validateRecipients(input: {
  to: string[]
  cc?: string[]
  bcc?: string[]
  pendingTo?: string
  pendingCc?: string
  pendingBcc?: string
}): RecipientValidationResult {
  const to = dedupeRecipients([...input.to, ...parseRecipientTokens(input.pendingTo ?? '')])
  const cc = dedupeRecipients([...(input.cc ?? []), ...parseRecipientTokens(input.pendingCc ?? '')])
  const bcc = dedupeRecipients([
    ...(input.bcc ?? []),
    ...parseRecipientTokens(input.pendingBcc ?? '')
  ])

  const invalidTo = to.filter((addr) => !isValidSingleEmail(addr))
  const invalidCc = cc.filter((addr) => !isValidSingleEmail(addr))
  const invalidBcc = bcc.filter((addr) => !isValidSingleEmail(addr))
  const invalidEmails = [...invalidTo, ...invalidCc, ...invalidBcc]

  if (invalidEmails.length > 0) {
    const firstInvalidField: 'to' | 'cc' | 'bcc' =
      invalidTo.length > 0 ? 'to' : invalidCc.length > 0 ? 'cc' : 'bcc'
    return {
      valid: false,
      to,
      cc,
      bcc,
      invalidEmails,
      firstInvalidField,
      errorMessage:
        invalidEmails.length === 1
          ? 'Fix or remove invalid email address before sending.'
          : 'Fix or remove invalid email addresses before sending.'
    }
  }

  if (to.length === 0) {
    return {
      valid: false,
      to,
      cc,
      bcc,
      invalidEmails: [],
      firstInvalidField: 'to',
      errorMessage: 'Add at least one recipient before sending.'
    }
  }

  return {
    valid: true,
    to,
    cc,
    bcc,
    invalidEmails: []
  }
}

export function extractEmailsFromHeaderText(text: string | undefined): string[] {
  if (!text) return []
  const matches = text.match(EXTRACT_EMAIL_REGEX)
  return matches ? dedupeRecipients(matches) : []
}

export function buildReplyAllRecipients(
  thread: ComposeThreadSource,
  messages: ComposeThreadParticipantMessage[],
  activeAccountEmail: string
): { to: string[]; cc: string[] } {
  const selfKey = cleanHeaderValue(activeAccountEmail).toLowerCase()
  const isSelfAddress = (addr: string) => cleanHeaderValue(addr).toLowerCase() === selfKey

  const latestExternal = [...messages]
    .reverse()
    .find((m) => !m.isSelf && isValidSingleEmail(m.fromEmail) && !isSelfAddress(m.fromEmail))

  const primaryToCandidate =
    latestExternal?.fromEmail ||
    (isValidSingleEmail(thread.latestFrom.email) && !isSelfAddress(thread.latestFrom.email)
      ? thread.latestFrom.email
      : '')

  const to = primaryToCandidate ? [cleanHeaderValue(primaryToCandidate)] : []
  const toKeys = new Set(to.map((e) => e.toLowerCase()))

  const ccCandidates: string[] = []
  const collect = (addr: string | undefined) => {
    if (!addr) return
    const cleaned = cleanHeaderValue(addr)
    if (!isValidSingleEmail(cleaned)) return
    const key = cleaned.toLowerCase()
    if (key === selfKey || toKeys.has(key)) return
    ccCandidates.push(cleaned)
  }

  for (const m of messages) {
    collect(m.fromEmail)
    for (const extracted of extractEmailsFromHeaderText(m.toLabel)) {
      collect(extracted)
    }
  }
  collect(thread.latestFrom.email)

  return {
    to,
    cc: dedupeRecipients(ccCandidates)
  }
}

export function buildReplySubject(
  subject: string,
  mode: 'Reply' | 'Reply All' | 'Forward'
): string {
  const trimmed = (subject || '').trim()
  if (!trimmed) return mode === 'Forward' ? 'Fwd:' : 'Re:'
  if (mode === 'Forward') {
    return /^fwd:\s*/i.test(trimmed) ? trimmed : `Fwd: ${trimmed}`
  }
  return /^re:\s*/i.test(trimmed) ? trimmed : `Re: ${trimmed}`
}

export function buildQuotedMessageBlock(
  thread: ComposeThreadSource,
  messages: ComposeThreadParticipantMessage[],
  mode: 'Reply' | 'Reply All' | 'Forward'
): { previewLine: string; fullQuoteText: string; inReplyTo: string } {
  const latestMsg = messages.length > 0 ? messages[messages.length - 1] : undefined
  const fromName = latestMsg?.fromName || thread.latestFrom.name || thread.latestFrom.email || 'Sender'
  const fromEmail = latestMsg?.fromEmail || thread.latestFrom.email || ''
  const datePart = latestMsg?.dateLabel || thread.dateLabel || ''
  const timePart = latestMsg?.timeLabel || thread.timeLabel || ''
  const when = [datePart, timePart].filter(Boolean).join(', ') || 'Earlier'
  const rawBody = (latestMsg?.body || latestMsg?.snippet || thread.snippet || '').trim()
  const firstLine = rawBody.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || ''
  const shortName = fromName.split(/\s+/)[0] || fromName

  const rawMessageId = cleanHeaderValue(latestMsg?.messageIdHeader || '')
  const inReplyTo = /^<[^<>\s]+>$/.test(rawMessageId) ? rawMessageId : ''

  if (mode === 'Forward') {
    const headerLines = [
      '---------- Forwarded message ----------',
      `From: ${fromEmail ? `${fromName} <${fromEmail}>` : fromName}`,
      `Date: ${when}`,
      `Subject: ${thread.subject || '(No subject)'}`,
      ...(latestMsg?.toLabel ? [`To: ${latestMsg.toLabel.replace(/^to\s+/i, '')}`] : [])
    ]
    const fullQuoteText = rawBody
      ? `${headerLines.join('\n')}\n\n${rawBody}`
      : headerLines.join('\n')
    const previewLine = firstLine
      ? `Forwarded from ${shortName}: ${firstLine}`
      : `Forwarded message from ${fromName} (${when})`
    return { previewLine, fullQuoteText, inReplyTo: '' }
  }

  const attribution = `On ${when}, ${fromEmail ? `${fromName} <${fromEmail}>` : fromName} wrote:`
  const quotedLines = rawBody
    ? rawBody
        .split(/\r?\n/)
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n')
    : ''
  const fullQuoteText = quotedLines ? `${attribution}\n${quotedLines}` : attribution
  const previewLine = firstLine
    ? `On ${datePart || when}, ${shortName} wrote: ${firstLine}`
    : `On ${datePart || when}, ${shortName} wrote…`
  return { previewLine, fullQuoteText, inReplyTo }
}

export function combineBodyAndQuote(body: string, quotedText: string): string {
  const trimmedQuote = quotedText.trim()
  if (!trimmedQuote) return body
  const trimmedBody = body.trimEnd()
  if (!trimmedBody) return trimmedQuote
  return `${trimmedBody}\n\n${trimmedQuote}`
}

export function isDraftMeaningful(draft: {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
}): boolean {
  return (
    draft.to.length > 0 ||
    draft.cc.length > 0 ||
    draft.bcc.length > 0 ||
    draft.subject.trim().length > 0 ||
    draft.body.trim().length > 0
  )
}
