// Builds the raw RFC 822 text of a plain-text message for the Gmail send API. Subjects and addresses often come
// from received mail, so no header value may carry a line break (which would start a new header such as Bcc),
// a subject that is not plain ASCII is RFC 2047 encoded, and every recipient must be one plain address.
export const SINGLE_EMAIL_REGEX =
  /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\.]+(?:\.[^\s@<>()[\],;:"\\.]+)+$/

export function cleanHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]/g, '').trim()
}

export function isValidSingleEmail(raw: string): boolean {
  const address = cleanHeaderValue(raw)
  return SINGLE_EMAIL_REGEX.test(address)
}

export function buildPlainTextMessage(m: {
  fromEmail: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
}): string {
  const clean = cleanHeaderValue
  const addresses = (list: string[]) =>
    list
      .map((raw) => {
        const address = clean(raw)
        if (!SINGLE_EMAIL_REGEX.test(address)) {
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
