import type nodemailerNs from 'nodemailer'
import { htmlToText } from '../../shared/html-text'
import type { EmailAddress, Message } from '../../shared/types'

/**
 * A send that broke off with no answer after the message was handed over: it may have gone out, so only the
 * person can say whether to send it again.
 */
export class MaybeSentError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`The connection broke before the mail server confirmed this message (${reason}), so it may have been sent. Look in Sent before you send it again.`)
  }
}

export const OUTGOING_HTML_ROOT_STYLE =
  "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #1a1a1a;"

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Converts plain text (preserving paragraphs and line breaks) into clean semantic HTML paragraphs.
 */
export function plainTextToOutgoingHtml(text: string): string {
  const normalized = (text || '').replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return ''
  const paragraphs = normalized.split(/\n{2,}/)
  return paragraphs
    .map((p) => `<p style="margin: 0 0 12px 0;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

/**
 * Wraps an outgoing HTML fragment in a neutral sans-serif root container when no root font-family
 * style is already present, so Outlook desktop and Gmail recipients never fall back to Times New Roman 12pt.
 */
export function wrapOutgoingHtml(html: string): string {
  const raw = html || ''
  const trimmed = raw.trim()
  if (!trimmed) return ''

  // If the caller supplied a full HTML document, only wrap if <body> lacks font-family and there is no <style>
  if (/^<!doctype\b|^<html\b/i.test(trimmed)) {
    if (/<body\b[^<>]*\bstyle=["'][^"'<>]*font-family\s*:/i.test(trimmed) || /<style\b/i.test(trimmed)) {
      return raw
    }
    const bodyMatch = raw.match(/<body\b[^<>]*>/i)
    if (bodyMatch && bodyMatch.index !== undefined) {
      const insertAt = bodyMatch.index + bodyMatch[0].length
      const closeIdx = raw.search(/<\/body>/i)
      if (closeIdx > insertAt) {
        return (
          raw.slice(0, insertAt) +
          `<div style="${OUTGOING_HTML_ROOT_STYLE}">` +
          raw.slice(insertAt, closeIdx) +
          '</div>' +
          raw.slice(closeIdx)
        )
      }
    }
    return raw
  }

  // Already has a root element declaring font-family
  if (/^<(?:div|span|p|table|body|section|article)\b[^<>]*\bstyle=["'][^"'<>]*font-family\s*:/i.test(trimmed)) {
    return raw
  }

  return `<div style="${OUTGOING_HTML_ROOT_STYLE}">${raw}</div>`
}

/**
 * Normalizes outgoing email bodies so every sent message has both a well-formatted text/plain
 * representation (preserving paragraphs and bullets) and a cleanly styled text/html representation.
 */
export function prepareOutgoingBodies(
  bodyText?: string,
  bodyHtml?: string
): { text: string; html: string } {
  const rawText = (bodyText || '').replace(/\r\n?/g, '\n')
  const rawHtml = bodyHtml || ''

  const text = rawText.trim() ? rawText : rawHtml.trim() ? htmlToText(rawHtml) : ''
  const html = rawHtml.trim()
    ? wrapOutgoingHtml(rawHtml)
    : rawText.trim()
      ? wrapOutgoingHtml(plainTextToOutgoingHtml(rawText))
      : ''

  return { text, html }
}

let cachedNodemailer: typeof nodemailerNs | null = null
async function getNodemailer(): Promise<typeof nodemailerNs> {
  if (!cachedNodemailer) {
    const mod = await import('nodemailer')
    cachedNodemailer = mod.default ?? (mod as unknown as typeof nodemailerNs)
  }
  return cachedNodemailer
}

export interface Rfc822AttachmentInput {
  filename: string
  content: Buffer
  contentType?: string
  cid?: string
  isInline?: boolean
}

function formatAddress(addr: EmailAddress): { name: string; address: string } | string {
  const email = (addr.email || '').trim()
  const name = (addr.name || '').trim()
  if (name && email) return { name, address: email }
  return email || name
}

function normalizeMessageId(raw?: string): string | undefined {
  const trimmed = (raw || '').trim()
  if (!trimmed) return undefined
  if (/^<[^<>\s]+@[^<>\s]+>$/.test(trimmed)) return trimmed
  if (/^[^<>\s]+@[^<>\s]+$/.test(trimmed)) return `<${trimmed}>`
  return undefined
}

/**
 * The same raw message with its sender-check results renamed. Copied into another mailbox, results a sender wrote
 * into the message would be on top, where that mailbox's own server puts the ones it stands for.
 */
export function withoutAuthResults(raw: Buffer): Buffer {
  const ends = [raw.indexOf('\r\n\r\n'), raw.indexOf('\n\n')].filter((i) => i >= 0)
  const end = ends.length > 0 ? Math.min(...ends) : raw.length
  const head = raw.subarray(0, end).toString('latin1').replace(/^(authentication-results[ \t]*:)/gim, 'X-Original-$1')
  return Buffer.concat([Buffer.from(head, 'latin1'), raw.subarray(end)])
}

/**
 * Synthesizes a standards-compliant RFC 822 raw message buffer from a stored EveryBox Message
 * (and optional attachment byte buffers). Used when exporting from providers that do not expose
 * raw RFC 822 directly (such as Classic Outlook COM).
 *
 * Security: streamTransport sets disableFileAccess and disableUrlAccess so nodemailer never reads
 * files or fetches URLs on its own.
 */
export async function buildRfc822FromMessage(
  msg: Pick<
    Message,
    'from' | 'to' | 'cc' | 'subject' | 'date' | 'bodyHtml' | 'bodyText' | 'messageIdHeader'
  > & {
    inReplyTo?: string
    references?: string
  },
  attachments: Rfc822AttachmentInput[] = []
): Promise<Buffer> {
  const nodemailer = await getNodemailer()
  const transporter = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
    disableFileAccess: true,
    disableUrlAccess: true
  })

  const messageId = normalizeMessageId(msg.messageIdHeader)
  const inReplyTo = normalizeMessageId(msg.inReplyTo)
  const { text, html } = prepareOutgoingBodies(msg.bodyText, msg.bodyHtml)

  const info = await transporter.sendMail({
    from: formatAddress(msg.from),
    to: msg.to.length > 0 ? msg.to.map(formatAddress) : undefined,
    cc: msg.cc.length > 0 ? msg.cc.map(formatAddress) : undefined,
    subject: msg.subject || '(No Subject)',
    date: Number.isFinite(msg.date) ? new Date(msg.date) : new Date(),
    messageId,
    inReplyTo,
    references: msg.references?.trim() || undefined,
    text: text || undefined,
    html: html || undefined,
    attachments: attachments.map((att) => ({
      filename: att.filename,
      content: att.content,
      contentType: att.contentType || 'application/octet-stream',
      cid: att.cid || undefined,
      contentDisposition: att.isInline && att.cid ? 'inline' : 'attachment'
    }))
  })

  const raw = info.message
  if (Buffer.isBuffer(raw)) return raw
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8')
  throw new Error('Failed to build RFC 822 message buffer.')
}
