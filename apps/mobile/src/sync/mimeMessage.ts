export interface OutboundMimeAttachment {
  filename: string
  mimeType: string
  contentBase64: string
}

function wrapBase64Lines(b64: string): string {
  const clean = b64.replace(/\s+/g, '')
  const lines: string[] = []
  for (let i = 0; i < clean.length; i += 76) {
    lines.push(clean.slice(i, i + 76))
  }
  return lines.join('\r\n')
}

function sanitizeMimeFilename(raw: string): string {
  return (raw || 'attachment').replace(/[\r\n\0"\\]/g, '_').trim() || 'attachment'
}

function sanitizeMimeType(raw: string): string {
  const clean = (raw || 'application/octet-stream').replace(/[\r\n\0;]/g, '').trim()
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(clean) ? clean : 'application/octet-stream'
}

// Builds the raw RFC 822 text of a plain-text or multipart/mixed message for the Gmail send API.
// Subjects and addresses often come from received mail, so no header value may carry a line break
// (which would start a new header such as Bcc), a subject that is not plain ASCII is RFC 2047
// encoded, and every recipient must be one plain address.
export function buildPlainTextMessage(m: {
  fromEmail: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  attachments?: OutboundMimeAttachment[]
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

  const headers = [
    `From: ${addresses([m.fromEmail])}`,
    `To: ${addresses(m.to)}`,
    ...(m.cc?.length ? [`Cc: ${addresses(m.cc)}`] : []),
    ...(m.bcc?.length ? [`Bcc: ${addresses(m.bcc)}`] : []),
    `Subject: ${encodedSubject}`,
    ...(/^<[^<>\s]+>$/.test(inReplyTo) ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    'MIME-Version: 1.0'
  ]

  const attachments = (m.attachments || []).filter((a) => Boolean(a && a.contentBase64))
  if (attachments.length === 0) {
    return [
      ...headers,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      m.bodyText
    ].join('\r\n')
  }

  const boundary = `----=_EveryBox_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  const parts: string[] = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    m.bodyText
  ]

  for (const att of attachments) {
    const safeFilename = sanitizeMimeFilename(att.filename)
    const safeMime = sanitizeMimeType(att.mimeType)
    parts.push(
      `--${boundary}`,
      `Content-Type: ${safeMime}; name="${safeFilename}"`,
      `Content-Disposition: attachment; filename="${safeFilename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64Lines(att.contentBase64)
    )
  }

  parts.push(`--${boundary}--`, '')
  return parts.join('\r\n')
}
