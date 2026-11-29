import type { Account, AISettings, ComposerAttachment, SendEmailPayload } from '../../shared/types'

// Everything the page sends over IPC is unchecked data: TypeScript types do not exist at
// runtime. These functions are the one place that data is checked before the main
// process acts on it.

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be text.`)
  return value
}

function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined || value === null ? undefined : text(value, field)
}

function textList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be a list.`)
  return value.map((item) => text(item, field))
}

function attachment(value: unknown): ComposerAttachment {
  if (typeof value !== 'object' || value === null) throw new TypeError('Attachment must be an object.')
  const a = value as Record<string, unknown>
  if (typeof a.size !== 'number' || !Number.isFinite(a.size)) throw new TypeError('Attachment size must be a number.')
  return {
    id: text(a.id, 'Attachment id'),
    filename: text(a.filename, 'Attachment filename'),
    mimeType: text(a.mimeType, 'Attachment type'),
    size: a.size,
    localPath: optionalText(a.localPath, 'Attachment path'),
    remoteMessageId: optionalText(a.remoteMessageId, 'Attachment message id'),
    remoteAttachmentId: optionalText(a.remoteAttachmentId, 'Attachment remote id')
  }
}

// A message to send or save. Bodies must be plain strings: the mail library treats an
// object in a body field as "read this file", which would let the page mail out any file.
export function parseSendEmailPayload(raw: unknown): SendEmailPayload {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('Message must be an object.')
  const p = raw as Record<string, unknown>
  if (p.scheduleAt !== undefined && (typeof p.scheduleAt !== 'number' || !Number.isFinite(p.scheduleAt))) {
    throw new TypeError('Schedule time must be a number.')
  }
  return {
    accountId: text(p.accountId, 'Account'),
    to: textList(p.to ?? [], 'To'),
    cc: p.cc === undefined ? undefined : textList(p.cc, 'Cc'),
    bcc: p.bcc === undefined ? undefined : textList(p.bcc, 'Bcc'),
    subject: text(p.subject ?? '', 'Subject'),
    bodyHtml: text(p.bodyHtml ?? '', 'Message body'),
    bodyText: text(p.bodyText ?? '', 'Message text'),
    replyToMessageId: optionalText(p.replyToMessageId, 'Reply reference'),
    threadId: optionalText(p.threadId, 'Thread'),
    draftThreadId: optionalText(p.draftThreadId, 'Draft thread'),
    draftRemoteId: optionalText(p.draftRemoteId, 'Draft id'),
    attachments: p.attachments === undefined ? undefined : (p.attachments as unknown[]).map(attachment),
    scheduleAt: p.scheduleAt as number | undefined
  }
}

function hostOf(url: string | undefined): string {
  return url && URL.canParse(url) ? new URL(url).host.toLowerCase() : (url || '').trim().toLowerCase()
}

// Servers that would start receiving this account's saved password if the update were
// applied: a different mail or calendar host, or encryption switched off.
export function newCredentialDestinations(prev: Account, next: Account): string[] {
  const changes: string[] = []
  const hostChanged = (a: string | undefined, b: string | undefined): boolean =>
    Boolean(b) && (a || '').trim().toLowerCase() !== (b || '').trim().toLowerCase()
  if (hostChanged(prev.imapHost, next.imapHost)) changes.push(`incoming mail server ${next.imapHost}`)
  if (hostChanged(prev.smtpHost, next.smtpHost)) changes.push(`outgoing mail server ${next.smtpHost}`)
  if (next.caldavUrl && hostOf(prev.caldavUrl) !== hostOf(next.caldavUrl)) {
    changes.push(`calendar server ${hostOf(next.caldavUrl)}`)
  }
  if (prev.imapSecure !== false && next.imapSecure === false && next.imapPort !== prev.imapPort) {
    changes.push(`incoming mail on port ${next.imapPort} without required encryption`)
  }
  return changes
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const AI_URL_FIELDS = ['localOpenAiUrl', 'ollamaUrl', 'lmStudioUrl'] as const

// AI server addresses in the new settings that point somewhere other than this computer
// and were not already in use. Email content is sent to these.
export function newRemoteAiHosts(prev: AISettings, next: AISettings): string[] {
  const hosts: string[] = []
  for (const field of AI_URL_FIELDS) {
    const url = (next[field] || '').trim()
    if (!url || url === (prev[field] || '').trim()) continue
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      throw new TypeError(`AI server address must be an http or https URL: ${url.slice(0, 80)}`)
    }
    const parsed = new URL(url)
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) hosts.push(parsed.host)
  }
  return hosts
}
