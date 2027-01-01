/** The text a person wrote in a reply, without the earlier mail quoted under it. */
export function stripQuotedReply(body: string): string {
  const normalized = (body || '').replace(/\r\n?/g, '\n')
  const cutMarkers = [
    /\nOn [^\n]{1,200}wrote:[ \t]*(?:\n|$)/i,
    /\nOn [^\n]{1,160}\n[^\n]{0,160}wrote:[ \t]*(?:\n|$)/i,
    /\n-{2,}[ \t]*Original Message[ \t]*-{2,}/i,
    /\n-{2,}[ \t]*Forwarded message[ \t]*-{2,}/i,
    /\n_{10,}[ \t]*\n(?:[ \t]*\n)?From:[ \t]/i,
    /\nFrom:[ \t][^\n]+\n(?:Sent|Date):[ \t]/i
  ]
  let cutAt = normalized.length
  for (const re of cutMarkers) {
    const idx = normalized.search(re)
    if (idx >= 0 && idx < cutAt && normalized.slice(0, idx).trim().length > 0) {
      cutAt = idx
    }
  }
  const cleaned = normalized.slice(0, cutAt)
  return cleaned
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Shorter endings ("Thanks!") are part of the message
const MIN_SIGNATURE_LENGTH = 10

/** Takes off the ending an email shares with its sender's previous one, which is their signature. Never the first line. */
export function stripRepeatedSignature(text: string, previous: string): string {
  const lines = text.trim().split('\n')
  const before = previous.trim().split('\n')
  let end = lines.length
  let shared = 0
  for (let i = lines.length, j = before.length; i > 1 && j > 0; i--, j--) {
    while (i > 1 && !lines[i - 1].trim()) i--
    while (j > 1 && !before[j - 1].trim()) j--
    const line = lines[i - 1].trim()
    if (i === 1 || line !== before[j - 1].trim()) break
    shared += line.length
    if (shared >= MIN_SIGNATURE_LENGTH) end = i - 1
  }
  return lines.slice(0, end).join('\n').trimEnd()
}
