export function isGmailHost(host: string): boolean {
  return /^imap\.(?:gmail|googlemail)\.com$/i.test(host.trim())
}

// A failed mail server test reports only the kind of failure, never the raw socket error
// or server banner, so the page cannot use it to read other services. `server` is the name as the
// person entered it, so that with two servers on the form they see which one to correct.
export function connectionFailureMessage(raw: string | undefined, imapHost = '', server = imapHost): string {
  const e = raw || ''
  const the = server.trim() ? `The server ${server.trim()}` : 'The server'
  if (/ECONNREFUSED|connection refused/i.test(e)) return `${the} refused the connection. Check its name and port.`
  if (/ENOTFOUND|EAI_AGAIN|UnknownHost|unable to resolve host/i.test(e)) {
    return `${the} could not be found. Check the spelling, or ask your mail provider for the right name.`
  }
  if (/timed? ?out|ETIMEDOUT/i.test(e)) return `${the} did not answer in time.`
  if (/certificate|self[- ]signed|\btls\b|\bssl\b|SSLHandshake|trust anchor/i.test(e)) return `The certificate of ${the.replace('The', 'the')} is not trusted.`
  if (/auth|credential|login|password/i.test(e)) {
    return isGmailHost(imapHost)
      ? 'Google did not accept this password. Your normal Gmail password does not work here: create an App Password in your Google Account and enter that instead.'
      : 'The email address or password was not accepted.'
  }
  return 'Could not connect to the mail server.'
}
