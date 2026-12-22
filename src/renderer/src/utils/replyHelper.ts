import { regionLocale } from '../../../shared/region'
import type { EmailAddress, Message, ThreadDetail } from '../../../shared/types'
import type { ComposerState, QuotedMessageContext } from '../store/useAppStore'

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
  // The quote travels inside the user's own message. A <style> element would apply to the
  // whole outgoing mail in the recipient's client, so only the quote's inline styles stay.
  let quotedHtml = ''
  if (msg.bodyHtml) {
    const doc = new DOMParser().parseFromString(msg.bodyHtml, 'text/html')
    doc.querySelectorAll('style').forEach((el) => el.remove())
    // Nor may anything in the quote leave its own block and paint over the user's words above
    // it: positioning, stacking, offsets, transforms, floats and negative (or computed) margins
    // go. Each style is written back as the CSS parser read it, so escapes and comments cannot
    // hide a property from this check.
    doc.body.querySelectorAll<HTMLElement>('[style]').forEach((el) => {
      for (const name of Array.from(el.style)) {
        const value = el.style.getPropertyValue(name)
        if (
          /^(?:position|z-index|top|right|bottom|left|inset.*|transform.*|translate|rotate|scale|float|offset.*)$/.test(name) ||
          (name.startsWith('margin') && (value === '' || value.includes('-')))
        ) {
          el.style.removeProperty(name)
        }
      }
      el.setAttribute('style', el.style.cssText)
    })
    quotedHtml = doc.body.innerHTML
  }
  return {
    fromName: msg.from.name || msg.from.email,
    fromEmail: msg.from.email,
    to: formatAddressList(msg.to),
    cc: msg.cc.length > 0 ? formatAddressList(msg.cc) : undefined,
    date: msg.date,
    subject: msg.subject || fallbackSubject,
    bodyHtml: quotedHtml || `<p>${escapeHtml(msg.bodyText || '').replace(/\n/g, '<br/>')}</p>`,
    bodyText: msg.bodyText || ''
  }
}

export function buildReplyComposerState(
  thread: ThreadDetail,
  mode: 'reply' | 'replyAll' | 'forward',
  targetMsg?: Message,
  opts?: { outlookPrefixes?: boolean }
): Partial<ComposerState> {
  const msg = targetMsg || thread.messages[thread.messages.length - 1]
  if (!msg) return {}

  const rawSubject = (thread.subject || msg.subject || '').trim()
  const isAlreadyRe = /^re:/i.test(rawSubject)
  const isAlreadyFwd = /^(fwd|fw):/i.test(rawSubject)
  const rePrefix = opts?.outlookPrefixes ? 'RE: ' : 'Re: '
  const fwdPrefix = opts?.outlookPrefixes ? 'FW: ' : 'Fwd: '

  const subject =
    mode === 'forward'
      ? isAlreadyFwd
        ? rawSubject
        : `${fwdPrefix}${rawSubject}`
      : isAlreadyRe
        ? rawSubject
        : `${rePrefix}${rawSubject}`

  const selfEmail = (thread.accountEmail || '').toLowerCase()
  const fromEmailLower = (msg.from.email || '').toLowerCase()

  // If replying to a message sent by this account, target the original recipients instead of self
  let toList: string[] = []
  if (mode !== 'forward') {
    if (fromEmailLower && fromEmailLower !== selfEmail) {
      toList = [msg.from.email]
    } else {
      const nonSelfTo = msg.to.map((p) => p.email).filter((e) => e && e.toLowerCase() !== selfEmail)
      toList = nonSelfTo.length > 0 ? nonSelfTo : msg.from.email ? [msg.from.email] : []
    }
  }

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

  const quotedBase = buildQuotedMessageContext(msg, rawSubject)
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
    quotedMessage
  }
}

// The quote is the containing block, clip and stacking context for everything quoted, so in
// the recipient's client nothing in it can cover the reply above. Wide content still scrolls.
const QUOTE_BLOCK_STYLE = 'position:relative;z-index:0;isolation:isolate;overflow-x:auto;overflow-y:hidden;'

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
      <div style="${QUOTE_BLOCK_STYLE}margin-top:20px;padding-top:12px;border-top:1px solid #d0d7de;color:#57606a;font-size:13px;">
        <div style="margin-bottom:10px;line-height:1.5;">
          <div style="font-weight:600;margin-bottom:4px;">---------- Forwarded message ----------</div>
          <div><strong>From:</strong> ${senderLabel}</div>
          <div><strong>Date:</strong> ${escapeHtml(dateStr)}</div>
          <div><strong>Subject:</strong> ${escapeHtml(q.subject)}</div>
          ${toRow}
          ${ccRow}
        </div>
        <div>${q.bodyHtml}</div>
      </div>
    `.trim()
  }

  return `
    <div style="${QUOTE_BLOCK_STYLE}margin-top:16px;padding-top:12px;border-top:1px solid #d0d7de;color:#57606a;font-size:13px;">
      <div style="margin-bottom:8px;">On ${escapeHtml(dateStr)}, ${senderLabel} wrote:</div>
      <blockquote style="margin:0 0 0 8px;padding-left:12px;border-left:2px solid #d0d7de;">
        ${q.bodyHtml}
      </blockquote>
    </div>
  `.trim()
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
