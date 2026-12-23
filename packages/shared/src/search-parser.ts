import type { ParsedSearchQuery } from './types'

function parseIsoDateStart(raw: string): number | undefined {
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  const day = Number(match[3])
  const d = new Date(year, month, day, 0, 0, 0, 0)
  return Number.isNaN(d.getTime()) ? undefined : d.getTime()
}

// Words that can follow "from" or "to" without naming a person
const NOT_A_PERSON =
  /^(my|me|mine|myself|the|a|an|this|that|these|those|all|any|each|every|everyone|anyone|someone|people|last|next|past|today|yesterday|tomorrow|now|do|be|and|or|in|on|at|it|you|your|our|his|her|their|them|us|here|there|work|home|date)$/i

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parseNaturalLanguageSearch(raw: string): ParsedSearchQuery {
  // Mask double-quoted literal phrases so NL rules and filler cleanup never alter them
  const quotedLiterals: string[] = []
  let working = raw.trim().replace(/"([^"]+)"/g, (_, inner: string) => {
    const idx = quotedLiterals.push(inner) - 1
    return `\u0000Q${idx}\u0000`
  })

  const pills: ParsedSearchQuery['pills'] = []
  let from: string | undefined
  let to: string | undefined
  let sentByMe: boolean | undefined
  let hasAttachment: boolean | undefined
  let attachmentType: string | undefined
  let afterDate: number | undefined
  let beforeDate: number | undefined
  let folder: string | undefined
  let isUnread: boolean | undefined

  const now = Date.now()
  const dayMs = 86400_000

  // 1. Explicit operators: from:, to:, in:, after:, before:, has:attachment, is:unread
  const fromOp = working.match(/\bfrom:([^\s\u0000]+)/i)
  if (fromOp) {
    from = fromOp[1]
    pills.push({ label: `From: ${from}`, key: 'from', value: from, rawText: fromOp[0] })
    working = working.replace(fromOp[0], '')
  }

  const toOp = working.match(/\bto:([^\s\u0000]+)/i)
  if (toOp) {
    to = toOp[1]
    pills.push({ label: `To: ${to}`, key: 'to', value: to, rawText: toOp[0] })
    working = working.replace(toOp[0], '')
  }

  const inOp = working.match(/\bin:([^\s\u0000]+)/i)
  if (inOp) {
    folder = inOp[1]
    pills.push({ label: `In: ${folder}`, key: 'folder', value: folder, rawText: inOp[0] })
    working = working.replace(inOp[0], '')
  }

  const afterOp = working.match(/\bafter:(\d{4}-\d{2}-\d{2})\b/i)
  if (afterOp) {
    const ts = parseIsoDateStart(afterOp[1])
    if (ts !== undefined) {
      afterDate = ts
      pills.push({ label: `After: ${afterOp[1]}`, key: 'afterDate', value: afterOp[1], rawText: afterOp[0] })
      working = working.replace(afterOp[0], '')
    }
  }

  const beforeOp = working.match(/\bbefore:(\d{4}-\d{2}-\d{2})\b/i)
  if (beforeOp) {
    const ts = parseIsoDateStart(beforeOp[1])
    if (ts !== undefined) {
      beforeDate = ts + dayMs
      pills.push({ label: `Before: ${beforeOp[1]}`, key: 'beforeDate', value: beforeOp[1], rawText: beforeOp[0] })
      working = working.replace(beforeOp[0], '')
    }
  }

  const hasAttachmentOp = working.match(/\bhas:attachment\b/i)
  if (hasAttachmentOp) {
    hasAttachment = true
    pills.push({ label: 'Has attachment', key: 'hasAttachment', value: 'true', rawText: hasAttachmentOp[0] })
    working = working.replace(/\bhas:attachment\b/gi, '')
  }

  const unreadOp = working.match(/\b(?:is:unread|unread)\b/i)
  if (unreadOp) {
    isUnread = true
    pills.push({ label: 'Unread', key: 'isUnread', value: 'true', rawText: unreadOp[0] })
    working = working.replace(/\b(?:is:unread|unread)\b/gi, '')
  }

  // 2. Natural-language attachment types ("pdf from maya last week").
  // Ambiguous words ("zip" as in zip code, "doc" as in doctor) require an explicit file/operator context.
  const explicitExtMatch = working.match(/(?:(?:\b(?:type|ext|has):)|\.)(doc|zip)\b/i)
  const contextualAmbiguousMatch =
    working.match(/\b(zip|doc)\s+(?:files?|archives?|attachments?|documents?)\b/i) ||
    working.match(/\b(?:attached|attachment|file)\s+(zip|doc)\b/i)
  const unambiguousFileMatch = working.match(/\b(pdf|docx|xlsx?|csv|png|jpe?g|attachment|attachments)\b/i)

  const fileTypeMatch = explicitExtMatch || contextualAmbiguousMatch || unambiguousFileMatch
  if (fileTypeMatch) {
    hasAttachment = true
    const t = fileTypeMatch[1].toLowerCase()
    if (!t.startsWith('attachment')) {
      attachmentType = t === 'jpeg' ? 'jpg' : t.replace(/x$/, '')
      pills.push({
        label: `Type: ${t.toUpperCase()}`,
        key: 'attachmentType',
        value: attachmentType,
        rawText: fileTypeMatch[0]
      })
    } else if (!pills.some((p) => p.key === 'hasAttachment')) {
      pills.push({
        label: 'Has attachment',
        key: 'hasAttachment',
        value: 'true',
        rawText: fileTypeMatch[0]
      })
    }
    working = working.replace(fileTypeMatch[0], '')
  }

  // 3. Natural-language sender ("from maya") and recipient ("emails I sent to maya"). A word that cannot be
  // a person ("from my work account", "to the team") is left in the text.
  if (!from) {
    const nlFrom = working.match(/\bfrom\s+([a-zA-Z0-9._@-]+)/i)
    if (nlFrom && !NOT_A_PERSON.test(nlFrom[1])) {
      from = nlFrom[1].replace(/[.,;:!?]+$/, '')
      pills.push({ label: `From: ${from}`, key: 'from', value: from, rawText: nlFrom[0] })
      working = working.replace(nlFrom[0], '')
    }
  }
  if (!to) {
    const nlTo =
      working.match(/\b(sent|send|emailed|wrote|written|replied|emails?|mail|messages?|replies)\s+to\s+([a-zA-Z0-9._@-]+)/i) ||
      working.match(/^()to\s+([a-zA-Z0-9._@-]+)/i)
    if (nlTo && !NOT_A_PERSON.test(nlTo[2])) {
      to = nlTo[2].replace(/[.,;:!?]+$/, '')
      sentByMe = /^(sent|send|emailed|wrote|written|replied)$/i.test(nlTo[1]) || /\b(i|i've|we)\s+(sent|wrote|emailed)\b/i.test(working)
      pills.push({ label: `To: ${to}`, key: 'to', value: to, rawText: nlTo[0] })
      working = working.replace(nlTo[0], '')
    }
  }
  if (from) from = from.replace(/[.,;:!?]+$/, '')

  // 4. Natural-language dates ("today", "yesterday", "last week", "this week", "last month")
  // Bare "today" inside a longer phrase (e.g. "USA Today", "meeting today") stays literal unless paired with
  // explicit temporal phrasing ("from today", "emails today", "date:today") or standalone.
  if (afterDate === undefined) {
    const todayExplicitMatch =
      working.match(/\bdate:today\b/i) ||
      working.match(/\b(?:from|sent|received|arrived|emails?|mail|messages?)\s+today\b/i) ||
      working.match(/\btoday\s+only\b/i) ||
      (working.trim().toLowerCase() === 'today' ? working.match(/\btoday\b/i) : null)

    if (todayExplicitMatch) {
      const start = new Date()
      start.setHours(0, 0, 0, 0)
      afterDate = start.getTime()
      pills.push({ label: 'Today', key: 'date', value: 'today', rawText: todayExplicitMatch[0] })
      working = working.replace(todayExplicitMatch[0], '')
    } else {
      const yesterdayMatch = working.match(/\byesterday\b/i)
      const lastWeekMatch = working.match(/\b(?:last week|past week|this week)\b/i)
      const lastMonthMatch = working.match(/\b(?:last month|past month|this month)\b/i)
      if (yesterdayMatch) {
        const start = new Date(now - dayMs)
        start.setHours(0, 0, 0, 0)
        afterDate = start.getTime()
        beforeDate = start.getTime() + dayMs
        pills.push({ label: 'Yesterday', key: 'date', value: 'yesterday', rawText: yesterdayMatch[0] })
        working = working.replace(/\byesterday\b/gi, '')
      } else if (lastWeekMatch) {
        afterDate = now - 7 * dayMs
        pills.push({ label: 'Last 7 days', key: 'date', value: 'last_week', rawText: lastWeekMatch[0] })
        working = working.replace(/\b(?:last week|past week|this week)\b/gi, '')
      } else if (lastMonthMatch) {
        afterDate = now - 30 * dayMs
        pills.push({ label: 'Last 30 days', key: 'date', value: 'last_month', rawText: lastMonthMatch[0] })
        working = working.replace(/\b(?:last month|past month|this month)\b/gi, '')
      }
    }
  }

  // Clean leftover filler words if pills were extracted
  let textQuery =
    pills.length > 0
      ? working
          .replace(/\b(what|i|sent|wrote|emailed|to|emails?|messages?|find|show|me|my|the|a|an|that|all|any|of|please)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : working.replace(/\s+/g, ' ').trim()

  // Restore quoted literal phrases verbatim into the literal text query
  if (quotedLiterals.length > 0) {
    textQuery = textQuery
      .replace(/\u0000Q(\d+)\u0000/g, (_, idx: string) => quotedLiterals[Number(idx)] ?? '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  return {
    raw,
    textQuery,
    from,
    to,
    sentByMe: sentByMe || undefined,
    hasAttachment,
    attachmentType,
    afterDate,
    beforeDate,
    folder,
    isUnread,
    pills
  }
}

/**
 * Dismisses a single parsed search pill by converting its matched token in `rawQuery`
 * into a quoted literal phrase so re-parsing keeps the text without re-extracting the pill.
 */
export function dismissSearchPill(
  rawQuery: string,
  pill: { key: string; value?: string; rawText?: string }
): string {
  let rawText = pill.rawText?.trim()
  if (!rawText) {
    const parsed = parseNaturalLanguageSearch(rawQuery)
    const matched = parsed.pills.find(
      (p) => p.key === pill.key && (pill.value === undefined || p.value === pill.value)
    )
    rawText = matched?.rawText?.trim()
  }
  if (!rawText) return rawQuery

  const quoted = `"${rawText.replace(/"/g, '')}"`
  const pattern = new RegExp(escapeRegExp(rawText), 'i') // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every special character is escaped, so the pattern is plain text

  // Avoid modifying inside already-quoted segments
  let replaced = false
  const parts = rawQuery.split(/("[^"]*")/g)
  const updated = parts
    .map((part) => {
      if (replaced || (part.startsWith('"') && part.endsWith('"'))) return part
      if (pattern.test(part)) {
        replaced = true
        return part.replace(pattern, () => quoted)
      }
      return part
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()

  return replaced ? updated : rawQuery
}

export const parseSearchQuery = parseNaturalLanguageSearch
