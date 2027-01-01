import { htmlToText, stripQuotedReply, stripRepeatedSignature } from '@everybox/shared'

interface PreviewedMessage {
  body: string
  bodyHtml?: string
  snippet: string
}

export const PREVIEW_LINES = 6
// More than this may not fit in the lines above on a phone
const PREVIEW_LENGTH = 220
// What a text preview cannot show
const NEEDS_FULL_VIEW = /<(?:img|a|table)\b/i

// The line mail apps put above a signature
const SIGNATURE_MARK = /\n--[ \t]*\n[^]*$/

const readableText = (m: PreviewedMessage): string => ((m.bodyHtml && htmlToText(m.bodyHtml)) || m.body).trim()

/**
 * The start of an earlier message as text, without quoted mail or a signature: one marked
 * as such, or one its sender's previous message also has. `hasMore` says whether opening the message shows anything else.
 */
export function messagePreview(message: PreviewedMessage, previous?: PreviewedMessage): { text: string; hasMore: boolean } {
  const full = readableText(message)
  const own = stripQuotedReply(full).replace(SIGNATURE_MARK, '').trimEnd()
  const text = previous ? stripRepeatedSignature(own, stripQuotedReply(readableText(previous))) : own
  return {
    text: text.slice(0, 2000) || message.snippet || 'No text in this email',
    hasMore:
      text !== full ||
      text.length > PREVIEW_LENGTH ||
      text.split('\n').length > PREVIEW_LINES ||
      NEEDS_FULL_VIEW.test(message.bodyHtml || '')
  }
}
