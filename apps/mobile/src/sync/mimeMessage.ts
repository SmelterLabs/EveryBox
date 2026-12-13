// Builds the raw RFC 822 text of a plain-text message for the Gmail send API. Subjects and addresses often come
// from received mail, so no header value may carry a line break (which would start a new header such as Bcc),
// a subject that is not plain ASCII is RFC 2047 encoded, and every recipient must be one plain address.
export function buildPlainTextMessage(m: {
  fromEmail: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
}): string {
  const clean = (value: string) => value.replace(/[\r\n\0]/g, '').trim()
  const addresses = (list: string[]) =>
    list
      .map((raw) => {
        const address = clean(raw)
        if (!/^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\.]+(?:\.[^\s@<>()[\],;:"\\.]+)+$/.test(address)) {
          throw new Error(`Not a single valid email address: ${address.slice(0, 80)}`)
        }
        return address
      })
      .join(', ')

  const subject = clean(m.subject)
  let encodedSubject = subject
  if (!/^[\x20-\x7e]*$/.test(subject)) {
    // Encoded words stay under 75 characters and never split a character's UTF-8 bytes
    const words: string[] = []
    let chunk: number[] = []
    for (const char of subject) {
      const bytes = [...new TextEncoder().encode(char)]
      if (chunk.length + bytes.length > 45) {
        words.push(chunk.map((b) => String.fromCharCode(b)).join(''))
        chunk = []
      }
      chunk.push(...bytes)
    }
    words.push(chunk.map((b) => String.fromCharCode(b)).join(''))
    encodedSubject = words.map((w) => `=?UTF-8?B?${btoa(w)}?=`).join('\r\n ')
  }
  const inReplyTo = clean(m.inReplyTo ?? '')

  return [
    `From: ${addresses([m.fromEmail])}`,
    `To: ${addresses(m.to)}`,
    ...(m.cc?.length ? [`Cc: ${addresses(m.cc)}`] : []),
    ...(m.bcc?.length ? [`Bcc: ${addresses(m.bcc)}`] : []),
    `Subject: ${encodedSubject}`,
    ...(/^<[^<>\s]+>$/.test(inReplyTo) ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    m.bodyText
  ].join('\r\n')
}

export interface MimeAttachmentInput {
  filename: string
  mimeType: string
  contentBase64: string
}

function wrapBase64Lines(base64: string, lineLength = 76): string {
  const clean = base64.replace(/\s+/g, '')
  const lines: string[] = []
  for (let i = 0; i < clean.length; i += lineLength) {
    lines.push(clean.slice(i, i + lineLength))
  }
  return lines.join('\r\n')
}

function sanitizeMimeParam(value: string, fallback: string): string {
  const cleaned = value.replace(/[\r\n\0"\\]/g, '_').trim()
  return cleaned || fallback
}

function sanitizeMimeType(mimeType: string): string {
  const cleaned = mimeType.replace(/[\r\n\0;]/g, '').trim()
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(cleaned)
    ? cleaned
    : 'application/octet-stream'
}

export function buildMultipartMessage(m: {
  fromEmail: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  attachments?: MimeAttachmentInput[]
}): string {
  if (!m.attachments || m.attachments.length === 0) {
    return buildPlainTextMessage(m)
  }

  const plain = buildPlainTextMessage(m)
  const splitIdx = plain.indexOf('\r\n\r\n')
  const baseHeaders = splitIdx > 0 ? plain.slice(0, splitIdx) : plain
  const boundary = `----=_EveryBox_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`

  const multipartHeaders = baseHeaders.replace(
    /^Content-Type:[^\r\n]*/im,
    `Content-Type: multipart/mixed; boundary="${boundary}"`
  )

  const parts: string[] = [
    `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${m.bodyText}`
  ]

  for (const att of m.attachments) {
    const safeName = sanitizeMimeParam(att.filename, 'attachment')
    const safeType = sanitizeMimeType(att.mimeType)
    const encodedBody = wrapBase64Lines(att.contentBase64)
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${safeType}; name="${safeName}"`,
        `Content-Disposition: attachment; filename="${safeName}"`,
        'Content-Transfer-Encoding: base64',
        '',
        encodedBody
      ].join('\r\n')
    )
  }

  parts.push(`--${boundary}--`)
  return `${multipartHeaders}\r\n\r\n${parts.join('\r\n')}`
}
