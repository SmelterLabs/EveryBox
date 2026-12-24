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
  /** Set for a picture shown inside the HTML, which names it by this id (`cid:`) */
  contentId?: string
}

/**
 * The same message with files attached, with an HTML version beside the text, or both. `boundary` must be
 * random text that cannot appear in the message; file names, types and ids are cleaned so none can add a header.
 */
export function buildMessageWithAttachments(
  m: Parameters<typeof buildPlainTextMessage>[0],
  attachments: MimeAttachment[],
  boundary: string,
  bodyHtml?: string
): string {
  const plain = buildPlainTextMessage(m)
  if (attachments.length === 0 && !bodyHtml) return plain
  if (!/^[A-Za-z0-9'()+_,.\/:=?-]{8,70}$/.test(boundary)) throw new Error('Invalid MIME boundary.')
  const split = plain.indexOf('\r\n\r\n')
  const headers = plain
    .slice(0, split)
    .split('\r\n')
    .filter((line) => !/^Content-Type:/i.test(line))
  const wrap = (data: string) => data.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '')
  const multipart = (kind: string, mark: string, parts: string[]) =>
    [`Content-Type: multipart/${kind}; boundary="${mark}"`, '', ...parts.flatMap((p) => [`--${mark}`, p]), `--${mark}--`, ''].join('\r\n')
  const filePart = (att: MimeAttachment) => {
    const name = att.filename.replace(/[\r\n\0]/g, '').trim() || 'attachment'
    // Quoted form for old readers (plain characters only) plus the full name for everyone else
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
    const encodedName = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(att.mimeType) ? att.mimeType : 'application/octet-stream'
    const data = att.base64.replace(/[^A-Za-z0-9+/=]/g, '')
    return [
      `Content-Type: ${type}; name="${asciiName}"`,
      'Content-Transfer-Encoding: base64',
      ...(att.contentId ? [`Content-ID: <${att.contentId.replace(/[<>\s\0]/g, '')}>`] : []),
      `Content-Disposition: ${att.contentId ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      '',
      wrap(data)
    ].join('\r\n')
  }

  let content = ['Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', m.bodyText].join('\r\n')
  if (bodyHtml) {
    let bytes = ''
    for (const b of new TextEncoder().encode(bodyHtml)) bytes += String.fromCharCode(b)
    // In base64 because a line of HTML can be longer than mail servers allow
    const html = ['Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', wrap(btoa(bytes))].join('\r\n')
    // The inner boundaries differ from the outer one at their start: a reader compares only the start of a line
    content = multipart('alternative', `a-${boundary}`, [content, html])
    const pictures = attachments.filter((a) => a.contentId)
    if (pictures.length > 0) content = multipart('related', `r-${boundary}`, [content, ...pictures.map(filePart)])
  }
  const files = attachments.filter((a) => !bodyHtml || !a.contentId)
  if (files.length > 0) content = multipart('mixed', boundary, [content, ...files.map(filePart)])
  return [...headers, content].join('\r\n')
}
