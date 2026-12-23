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
  references?: string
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
  const isMessageId = (value: string) => /^<[^<>\s]+>$/.test(value)
  const inReplyTo = [clean(m.inReplyTo ?? '')].filter(isMessageId)
  const references = (m.references ?? '').split(/[\s\0]+/).filter(isMessageId)
  const chain = references.length > 0 ? references : inReplyTo

  return [
    `From: ${addresses([m.fromEmail])}`,
    `To: ${addresses(m.to)}`,
    ...(m.cc?.length ? [`Cc: ${addresses(m.cc)}`] : []),
    ...(m.bcc?.length ? [`Bcc: ${addresses(m.bcc)}`] : []),
    `Subject: ${encodedSubject}`,
    ...inReplyTo.map((id) => `In-Reply-To: ${id}`),
    ...(chain.length > 0 ? [`References: ${chain.join(' ')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    m.bodyText
  ].join('\r\n')
}

export interface MimeAttachment {
  filename: string
  mimeType: string
  /** The file's bytes in standard base64, with or without line breaks */
  base64: string
}

/**
 * The same message with files attached: a multipart/mixed message whose first part is the text.
 * `boundary` must be random text that cannot appear in the message; file names and types are cleaned
 * so neither can add a header.
 */
export function buildMessageWithAttachments(
  m: Parameters<typeof buildPlainTextMessage>[0],
  attachments: MimeAttachment[],
  boundary: string
): string {
  const plain = buildPlainTextMessage(m)
  if (attachments.length === 0) return plain
  if (!/^[A-Za-z0-9'()+_,.\/:=?-]{8,70}$/.test(boundary)) throw new Error('Invalid MIME boundary.')
  const split = plain.indexOf('\r\n\r\n')
  const headers = plain
    .slice(0, split)
    .split('\r\n')
    .filter((line) => !/^Content-Type:/i.test(line))
  const parts: string[] = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    m.bodyText
  ]
  for (const att of attachments) {
    const name = att.filename.replace(/[\r\n\0]/g, '').trim() || 'attachment'
    // Quoted form for old readers (plain characters only) plus the full name for everyone else
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
    const encodedName = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(att.mimeType) ? att.mimeType : 'application/octet-stream'
    const data = att.base64.replace(/[^A-Za-z0-9+/=]/g, '')
    parts.push(
      `--${boundary}`,
      `Content-Type: ${type}; name="${asciiName}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      '',
      data.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '')
    )
  }
  parts.push(`--${boundary}--`, '')
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts].join('\r\n')
}
