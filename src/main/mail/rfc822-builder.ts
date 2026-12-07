import type nodemailerNs from 'nodemailer'
import type { EmailAddress, Message } from '../../shared/types'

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

  const info = await transporter.sendMail({
    from: formatAddress(msg.from),
    to: msg.to.length > 0 ? msg.to.map(formatAddress) : undefined,
    cc: msg.cc.length > 0 ? msg.cc.map(formatAddress) : undefined,
    subject: msg.subject || '(No Subject)',
    date: Number.isFinite(msg.date) ? new Date(msg.date) : new Date(),
    messageId,
    inReplyTo,
    references: msg.references?.trim() || undefined,
    text: msg.bodyText || undefined,
    html: msg.bodyHtml || undefined,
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
