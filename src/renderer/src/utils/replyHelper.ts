import { regionLocale } from '../../../shared/region'
import type { EmailAddress, Message, ThreadDetail } from '../../../shared/types'
import type { ComposerState, QuotedMessageContext } from '../store/useAppStore'
import { createTrustedQuotedHtml, type TrustedQuotedHtml } from './composerHtml'
import { sanitizeQuotedHtml } from './sanitizeHtml'

const SANITIZED_QUOTED_BODY = Symbol('everybox.sanitizedQuotedBody')

type SanitizedQuotedMessageContext = QuotedMessageContext & {
  [SANITIZED_QUOTED_BODY]?: string
}

export function isPreSanitizedQuotedMessage(q: QuotedMessageContext): boolean {
  const marked = (q as SanitizedQuotedMessageContext)[SANITIZED_QUOTED_BODY]
  return typeof marked === 'string' && marked === q.bodyHtml
}

function formatAddress(addr: EmailAddress): string {
  if (!addr) return ''
  return addr.name ? `${addr.name} <${addr.email}>` : addr.email
}

function formatAddressList(addrs: EmailAddress[]): string {
  return addrs.map(formatAddress).filter(Boolean).join(', ')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function buildQuotedMessageContext(msg: Message, fallbackSubject: string): QuotedMessageContext {
  const bodyHtml =
    sanitizeQuotedHtml(msg.bodyHtml) ||
    `<p>${escapeHtml(msg.bodyText || '').replace(/\n/g, '<br/>')}</p>`
  const context: SanitizedQuotedMessageContext = {
    fromName: msg.from.name || msg.from.email,
    fromEmail: msg.from.email,
    to: formatAddressList(msg.to),
    cc: msg.cc.length > 0 ? formatAddressList(msg.cc) : undefined,
    date: msg.date,
    subject: msg.subject || fallbackSubject,
    bodyHtml,
    bodyText: msg.bodyText || '',
    [SANITIZED_QUOTED_BODY]: bodyHtml
  }
  return context
}

/**
 * Who an answer to a message goes to: its sender, or for the person's own message the people they
 * wrote to. Anyone can write the account's address into From, so that alone does not make it theirs.
 */
export function replyRecipients(thread: Pick<ThreadDetail, 'accountEmail'>, msg: Message): EmailAddress[] {
  const isSelf = (email?: string): boolean => (email || '').toLowerCase() === (thread.accountEmail || '').toLowerCase()
  if (msg.isSent || msg.isDraft || (msg.senderVerified && isSelf(msg.from.email))) {
    const others = msg.to.filter((p) => p.email && !isSelf(p.email))
    if (others.length > 0) return others
  }
  return msg.from.email ? [msg.from] : []
}

export function replySubject(
  thread: Pick<ThreadDetail, 'subject'>,
  msg: Message,
  mode: 'reply' | 'replyAll' | 'forward',
  opts?: { outlookPrefixes?: boolean }
): string {
  const subject = (thread.subject || msg.subject || '').trim()
  if (mode === 'forward') return /^(fwd|fw):/i.test(subject) ? subject : `${opts?.outlookPrefixes ? 'FW: ' : 'Fwd: '}${subject}`
  return /^re:/i.test(subject) ? subject : `${opts?.outlookPrefixes ? 'RE: ' : 'Re: '}${subject}`
}

/** The message a reply answers when none is chosen: the newest that is not a draft, which nobody has received, nor thrown away. */
export function messageToAnswer(messages: Message[]): Message | undefined {
  const received = messages.filter((m) => !m.isDraft)
  return received.filter((m) => m.folderRole !== 'trash').at(-1) ?? received.at(-1) ?? messages.at(-1)
}

export function buildReplyComposerState(
  thread: ThreadDetail,
  mode: 'reply' | 'replyAll' | 'forward',
  targetMsg?: Message,
  opts?: { outlookPrefixes?: boolean }
): Partial<ComposerState> {
  const msg = targetMsg || messageToAnswer(thread.messages)
  if (!msg) return {}

  const subject = replySubject(thread, msg, mode, opts)
  const selfEmail = (thread.accountEmail || '').toLowerCase()
  const toList = mode === 'forward' ? [] : replyRecipients(thread, msg).map((p) => p.email)

  const toLowerSet = new Set(toList.map((e) => e.toLowerCase()))
  const ccList =
    mode === 'replyAll'
      ? Array.from(
          new Set(
            [...msg.to, ...msg.cc]
              .map((p) => p.email)
              .filter((email) => {
                const lower = (email || '').toLowerCase()
                return lower && lower !== selfEmail && !toLowerSet.has(lower)
              })
          )
        )
      : []

  const quotedBase = buildQuotedMessageContext(msg, (thread.subject || msg.subject || '').trim())
  const quotedMessage: QuotedMessageContext =
    mode === 'forward' ? { ...quotedBase, isForward: true } : quotedBase

  return {
    mode,
    accountId: thread.accountId,
    to: toList.join(', '),
    cc: ccList.join(', '),
    bcc: '',
    subject,
    body: '',
    replyToThreadId: thread.id,
    replyToMessageId: msg.messageIdHeader,
    quotedMessage,
    // Each file gets an id of its own: the original keeps the one it is stored under
    ...(mode === 'forward'
      ? {
          attachments: msg.attachments
            .filter((a) => !a.isInline)
            .map((a) => ({
              id: `forward-att-${crypto.randomUUID()}`,
              filename: a.filename,
              mimeType: a.mimeType,
              size: a.size,
              forwardOf: { messageId: msg.id, attachmentId: a.id }
            }))
        }
      : {})
  }
}

// The quoted message has a box of its own, so nothing in it can paint over the lines that say who
// wrote it. Wide content still scrolls. (The block around the whole quote: wrapQuotedReplyHtml.)
const QUOTED_BODY_STYLE = 'overflow-x:auto;overflow-y:hidden;'

export function formatQuotedReplyHtml(q: QuotedMessageContext): string {
  const dateStr = new Date(q.date).toLocaleString(regionLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  const senderLabel = q.fromName && q.fromName !== q.fromEmail
    ? `${escapeHtml(q.fromName)} &lt;${escapeHtml(q.fromEmail)}&gt;`
    : escapeHtml(q.fromEmail)

  if (q.isForward) {
    const toRow = q.to ? `<div><strong>To:</strong> ${escapeHtml(q.to)}</div>` : ''
    const ccRow = q.cc ? `<div><strong>Cc:</strong> ${escapeHtml(q.cc)}</div>` : ''
    return `
      <div style="margin-top:20px;padding-top:12px;border-top:1px solid #d0d7de;color:#57606a;font-size:13px;">
        <div style="margin-bottom:10px;line-height:1.5;">
          <div style="font-weight:600;margin-bottom:4px;">---------- Forwarded message ----------</div>
          <div><strong>From:</strong> ${senderLabel}</div>
          <div><strong>Date:</strong> ${escapeHtml(dateStr)}</div>
          <div><strong>Subject:</strong> ${escapeHtml(q.subject)}</div>
          ${toRow}
          ${ccRow}
        </div>
        <div style="${QUOTED_BODY_STYLE}">${q.bodyHtml}</div>
      </div>
    `.trim()
  }

  return `
    <div style="margin-top:16px;padding-top:12px;border-top:1px solid #d0d7de;color:#57606a;font-size:13px;">
      <div style="margin-bottom:8px;">On ${escapeHtml(dateStr)}, ${senderLabel} wrote:</div>
      <blockquote style="${QUOTED_BODY_STYLE}margin:0 0 0 8px;padding-left:12px;border-left:2px solid #d0d7de;">
        ${q.bodyHtml}
      </blockquote>
    </div>
  `.trim()
}

/**
 * Formats a quoted message for `composeOutgoingEmail`, returning a trusted pre-sanitized wrapper
 * only when `q.bodyHtml` came untouched from `buildQuotedMessageContext` (which already ran
 * `sanitizeQuotedHtml`). Untrusted or modified objects return a plain string so `composeOutgoingEmail`
 * still sanitizes them.
 */
export function formatQuotedReplyForCompose(q: QuotedMessageContext): string | TrustedQuotedHtml {
  const html = formatQuotedReplyHtml(q)
  return isPreSanitizedQuotedMessage(q) ? createTrustedQuotedHtml(html) : html
}

export function formatQuotedReplyText(q: QuotedMessageContext): string {
  const dateStr = new Date(q.date).toLocaleString(regionLocale())
  const sender = q.fromName && q.fromName !== q.fromEmail ? `${q.fromName} <${q.fromEmail}>` : q.fromEmail
  if (q.isForward) {
    const toLine = q.to ? `\nTo: ${q.to}` : ''
    const ccLine = q.cc ? `\nCc: ${q.cc}` : ''
    return `\n\n---------- Forwarded message ----------\nFrom: ${sender}\nDate: ${dateStr}\nSubject: ${q.subject}${toLine}${ccLine}\n\n${q.bodyText || ''}`
  }
  const quotedLines = (q.bodyText || '')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  return `\n\nOn ${dateStr}, ${sender} wrote:\n${quotedLines}`
}
