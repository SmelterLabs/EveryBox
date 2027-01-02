import type { AccountIconId, EmailAddress, Folder } from './types'

export interface MeetingPrepAttendee {
  email: string
  name: string
  status?: string
  organizer?: boolean
  optional?: boolean
  threadCount: number
  unreadCount: number
  waitingOnYouCount: number
  latestThreadAt?: number
}

export interface MeetingPrepThread {
  id: string
  accountId: string
  accountColor: string
  accountIcon?: AccountIconId
  accountEmail: string
  subject: string
  snippet: string
  lastMessageAt: number
  messageCount: number
  isRead: boolean
  hasAttachments: boolean
  waitingOnYou: boolean
  matchedAttendees: string[]
  matchReason: 'attendee' | 'topic'
}

export interface MeetingPrepAttachment {
  id: string
  messageId: string
  threadId: string
  accountId: string
  accountColor: string
  filename: string
  mimeType: string
  size: number
  date: number
  senderEmail: string
  senderName: string
  threadSubject: string
  localPath?: string
  remoteMessageId?: string
  remoteAttachmentId?: string
  folderRole?: Folder['role']
  folderName?: string
}

export interface MeetingPrepPastMeeting {
  id: string
  title: string
  startAt: number
  endAt: number
  accountColor: string
  calendarName: string
}

export interface MeetingPrepSummary {
  eventId: string
  threadCount: number
  unreadCount: number
  waitingOnYouCount: number
  attachmentCount: number
  pastMeetingCount: number
  summaryLine: string
}

export interface MeetingPrepDossier extends MeetingPrepSummary {
  eventTitle: string
  attendeeEmails: string[]
  attendees: MeetingPrepAttendee[]
  recentThreads: MeetingPrepThread[]
  attachments: MeetingPrepAttachment[]
  pastMeetings: MeetingPrepPastMeeting[]
  matchMode: 'attendees' | 'topic' | 'none'
}

export interface MeetingPrepEventInput {
  id: string
  title: string
  startAt: number
  endAt: number
  accountId: string
  accountEmail?: string
  accountColor?: string
  calendarName?: string
  organizer?: { name?: string; email: string }
  attendees: { name?: string; email: string; status?: string; organizer?: boolean; optional?: boolean }[]
}

export interface MeetingPrepThreadInput {
  id: string
  accountId: string
  accountColor: string
  accountIcon?: AccountIconId
  accountEmail: string
  subject: string
  snippet: string
  participants: EmailAddress[]
  latestFrom: EmailAddress
  latestExternalFrom?: EmailAddress
  lastMessageAt: number
  messageCount: number
  isRead: boolean
  hasAttachments: boolean
  folderRole: Folder['role'] | string
  waitingSince?: number
}

const CALENDAR_RESOURCE_DOMAINS = [
  'resource.calendar.google.com',
  'group.calendar.google.com',
  'import.calendar.google.com',
  'holiday.calendar.google.com'
]

const TITLE_STOPWORDS = new Set([
  'a', 'an', 'and', 'at', 'by', 'call', 'catch', 'catchup', 'check', 'checkin',
  'daily', 'discussion', 'for', 'from', 'in', 'into', 'meeting', 'monthly', 'of',
  'on', 'one', 'our', 'prep', 'quick', 're', 'review', 'session', 'standup',
  'sync', 'team', 'the', 'to', 'touch', 'touchbase', 'update', 'weekly', 'with',
  'appointment', 'chat', 'coffee', 'lunch', 'dinner', 'follow', 'followup'
])

export function normalizePrepEmail(raw?: string | null): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return ''
  const angle = trimmed.match(/<([^<>]+)>/)
  const addr = (angle ? angle[1] : trimmed).trim().toLowerCase()
  if (!addr.includes('@') || addr.startsWith('/')) return ''
  return addr
}

export function isCalendarResourceAddress(email: string): boolean {
  const normalized = normalizePrepEmail(email)
  if (!normalized) return false
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1)
  return CALENDAR_RESOURCE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))
}

export function collectExternalAttendeeEmails(
  event: Pick<MeetingPrepEventInput, 'organizer' | 'attendees' | 'accountEmail'>,
  ownAccountEmails: Iterable<string> = []
): string[] {
  const own = new Set<string>()
  for (const e of ownAccountEmails) {
    const norm = normalizePrepEmail(e)
    if (norm) own.add(norm)
  }
  if (event.accountEmail) {
    const norm = normalizePrepEmail(event.accountEmail)
    if (norm) own.add(norm)
  }

  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw?: string): void => {
    const norm = normalizePrepEmail(raw)
    if (!norm || own.has(norm) || isCalendarResourceAddress(norm) || seen.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }
  for (const att of event.attendees || []) {
    push(att.email)
  }
  if (event.organizer?.email) {
    push(event.organizer.email)
  }
  return out
}

export function extractMeetingTitleKeywords(title: string): string[] {
  const tokens = (title || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !TITLE_STOPWORDS.has(t) && !/^\d+$/.test(t))
  return Array.from(new Set(tokens)).slice(0, 5)
}

function collectThreadParticipantEmails(thread: MeetingPrepThreadInput): Set<string> {
  const set = new Set<string>()
  const add = (raw?: string): void => {
    const norm = normalizePrepEmail(raw)
    if (norm) set.add(norm)
  }
  add(thread.latestFrom?.email)
  add(thread.latestExternalFrom?.email)
  for (const p of thread.participants || []) {
    add(p?.email)
  }
  return set
}

const AUTOMATED_LOCAL_PARTS =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster|notifications?|alerts?|calendar-notification|bounce|automated)\b/i
const READ_WAITING_WINDOW_MS = 21 * 86_400_000

export function isPrepThreadWaitingOnYou(
  thread: Pick<
    MeetingPrepThreadInput,
    'folderRole' | 'isRead' | 'latestFrom' | 'waitingSince' | 'accountEmail' | 'lastMessageAt'
  >,
  ownEmails: Set<string>,
  nowMs: number = Date.now()
): boolean {
  if (thread.folderRole !== 'inbox') return false
  if (thread.waitingSince) return false
  const latestFrom = normalizePrepEmail(thread.latestFrom?.email)
  if (!latestFrom) return false
  const accEmail = normalizePrepEmail(thread.accountEmail)
  if (ownEmails.has(latestFrom) || (accEmail && latestFrom === accEmail)) {
    return false
  }
  const atIdx = latestFrom.indexOf('@')
  const localPart = atIdx > 0 ? latestFrom.slice(0, atIdx) : latestFrom
  if (AUTOMATED_LOCAL_PARTS.test(localPart)) return false
  if (!thread.isRead) return true
  return Number.isFinite(thread.lastMessageAt) && nowMs - thread.lastMessageAt <= READ_WAITING_WINDOW_MS
}

export function formatMeetingPrepSummaryLine(counts: {
  threadCount: number
  unreadCount: number
  waitingOnYouCount: number
  attachmentCount: number
  pastMeetingCount: number
  matchMode: 'attendees' | 'topic' | 'none'
}): string {
  const parts: string[] = []
  if (counts.threadCount > 0) {
    parts.push(`${counts.threadCount} recent thread${counts.threadCount === 1 ? '' : 's'}`)
  }
  if (counts.waitingOnYouCount > 0) {
    parts.push(`${counts.waitingOnYouCount} awaiting reply`)
  } else if (counts.unreadCount > 0) {
    parts.push(`${counts.unreadCount} unread`)
  }
  if (counts.attachmentCount > 0) {
    parts.push(`${counts.attachmentCount} file${counts.attachmentCount === 1 ? '' : 's'}`)
  }
  if (counts.pastMeetingCount > 0 && parts.length < 3) {
    parts.push(`${counts.pastMeetingCount} past meeting${counts.pastMeetingCount === 1 ? '' : 's'}`)
  }
  if (parts.length === 0) {
    return counts.matchMode === 'none'
      ? 'No prior mail context found locally'
      : 'No recent threads found across your accounts'
  }
  return parts.join(' · ')
}

export function buildMeetingPrepDossier(input: {
  event: MeetingPrepEventInput
  ownAccountEmails: Iterable<string>
  candidateThreads: MeetingPrepThreadInput[]
  candidateAttachments?: MeetingPrepAttachment[]
  candidatePastEvents?: MeetingPrepEventInput[]
  maxThreads?: number
  maxAttachments?: number
  maxPastMeetings?: number
  nowMs?: number
}): MeetingPrepDossier {
  const maxThreads = input.maxThreads ?? 6
  const maxAttachments = input.maxAttachments ?? 8
  const maxPastMeetings = input.maxPastMeetings ?? 4
  const nowMs = input.nowMs ?? Date.now()

  const ownEmails = new Set<string>()
  for (const e of input.ownAccountEmails) {
    const norm = normalizePrepEmail(e)
    if (norm) ownEmails.add(norm)
  }
  if (input.event.accountEmail) {
    const norm = normalizePrepEmail(input.event.accountEmail)
    if (norm) ownEmails.add(norm)
  }

  const attendeeEmails = collectExternalAttendeeEmails(input.event, ownEmails)
  const attendeeSet = new Set(attendeeEmails)
  const keywords = attendeeEmails.length === 0 ? extractMeetingTitleKeywords(input.event.title) : []
  const matchMode: 'attendees' | 'topic' | 'none' =
    attendeeEmails.length > 0 ? 'attendees' : keywords.length > 0 ? 'topic' : 'none'

  // Build per-attendee profile map
  const attendeeMap = new Map<string, MeetingPrepAttendee>()
  for (const att of input.event.attendees || []) {
    const norm = normalizePrepEmail(att.email)
    if (!norm || !attendeeSet.has(norm)) continue
    if (!attendeeMap.has(norm)) {
      attendeeMap.set(norm, {
        email: norm,
        name: (att.name || '').trim() || norm,
        status: att.status,
        organizer: att.organizer,
        optional: att.optional,
        threadCount: 0,
        unreadCount: 0,
        waitingOnYouCount: 0
      })
    }
  }
  if (input.event.organizer?.email) {
    const norm = normalizePrepEmail(input.event.organizer.email)
    if (norm && attendeeSet.has(norm) && !attendeeMap.has(norm)) {
      attendeeMap.set(norm, {
        email: norm,
        name: (input.event.organizer.name || '').trim() || norm,
        organizer: true,
        threadCount: 0,
        unreadCount: 0,
        waitingOnYouCount: 0
      })
    }
  }

  interface ScoredThread {
    thread: MeetingPrepThread
    score: number
  }

  const scored: ScoredThread[] = []
  const seenThreadIds = new Set<string>()

  for (const t of input.candidateThreads) {
    if (seenThreadIds.has(t.id)) continue
    if (t.folderRole === 'trash' || t.folderRole === 'junk') continue

    let matchedAttendees: string[] = []
    let matchReason: 'attendee' | 'topic' | null = null

    if (matchMode === 'attendees') {
      const participants = collectThreadParticipantEmails(t)
      for (const email of attendeeEmails) {
        if (participants.has(email)) matchedAttendees.push(email)
      }
      if (matchedAttendees.length > 0) matchReason = 'attendee'
    } else if (matchMode === 'topic') {
      const haystack = `${t.subject} ${t.snippet}`.toLowerCase()
      const hits = keywords.filter((kw) => haystack.includes(kw))
      if (hits.length >= Math.min(2, keywords.length) || (keywords.length === 1 && hits.length === 1)) {
        matchReason = 'topic'
      }
    }

    if (!matchReason) continue
    seenThreadIds.add(t.id)

    const waitingOnYou = isPrepThreadWaitingOnYou(t, ownEmails, nowMs)
    for (const email of matchedAttendees) {
      const entry = attendeeMap.get(email)
      if (!entry) continue
      entry.threadCount += 1
      if (!t.isRead) entry.unreadCount += 1
      if (waitingOnYou) entry.waitingOnYouCount += 1
      if (!entry.latestThreadAt || t.lastMessageAt > entry.latestThreadAt) {
        entry.latestThreadAt = t.lastMessageAt
      }
    }

    // Deterministic priority: awaiting reply > unread > multi-attendee overlap > recency
    const ageDays = Math.max(0, (nowMs - t.lastMessageAt) / 86_400_000)
    const recencyScore = 100 / (1 + ageDays / 14)
    const score =
      recencyScore +
      (waitingOnYou ? 60 : 0) +
      (!t.isRead ? 25 : 0) +
      Math.min(matchedAttendees.length, 4) * 15 +
      (t.hasAttachments ? 8 : 0)

    scored.push({
      score,
      thread: {
        id: t.id,
        accountId: t.accountId,
        accountColor: t.accountColor,
        accountIcon: t.accountIcon,
        accountEmail: t.accountEmail,
        subject: t.subject,
        snippet: t.snippet,
        lastMessageAt: t.lastMessageAt,
        messageCount: t.messageCount,
        isRead: t.isRead,
        hasAttachments: t.hasAttachments,
        waitingOnYou,
        matchedAttendees,
        matchReason
      }
    })
  }

  scored.sort((a, b) => b.score - a.score || b.thread.lastMessageAt - a.thread.lastMessageAt)
  const allMatchedThreads = scored.map((s) => s.thread)
  const recentThreads = allMatchedThreads.slice(0, maxThreads)
  const matchedThreadIdSet = new Set(allMatchedThreads.map((t) => t.id))

  // Deduplicate attachments by (threadId + filename + size) keeping newest
  const seenAttachmentKey = new Set<string>()
  const attachments = (input.candidateAttachments || [])
    .filter((att) => matchedThreadIdSet.has(att.threadId))
    .sort((a, b) => b.date - a.date)
    .filter((att) => {
      const key = `${att.threadId}|${att.filename.toLowerCase()}|${att.size}`
      if (seenAttachmentKey.has(key)) return false
      seenAttachmentKey.add(key)
      return true
    })
    .slice(0, maxAttachments)

  // Past meetings with overlapping attendees or same normalized title
  const normEventTitle = (input.event.title || '').trim().toLowerCase()
  const seenPast = new Set<string>()
  const pastMeetings: MeetingPrepPastMeeting[] = (input.candidatePastEvents || [])
    .filter((pe) => pe.id !== input.event.id && pe.startAt < input.event.startAt)
    .filter((pe) => {
      const peNormTitle = (pe.title || '').trim().toLowerCase()
      if (normEventTitle && peNormTitle === normEventTitle) return true
      if (attendeeSet.size === 0) return false
      const peEmails = collectExternalAttendeeEmails(pe, ownEmails)
      return peEmails.some((e) => attendeeSet.has(e))
    })
    .sort((a, b) => b.startAt - a.startAt)
    .filter((pe) => {
      const dedupeKey = `${Math.floor(pe.startAt / 60_000)}|${(pe.title || '').trim().toLowerCase()}`
      if (seenPast.has(dedupeKey)) return false
      seenPast.add(dedupeKey)
      return true
    })
    .slice(0, maxPastMeetings)
    .map((pe) => ({
      id: pe.id,
      title: pe.title,
      startAt: pe.startAt,
      endAt: pe.endAt,
      accountColor: pe.accountColor || '#3B82F6',
      calendarName: pe.calendarName || 'Calendar'
    }))

  const unreadCount = allMatchedThreads.filter((t) => !t.isRead).length
  const waitingOnYouCount = allMatchedThreads.filter((t) => t.waitingOnYou).length
  const summaryLine = formatMeetingPrepSummaryLine({
    threadCount: allMatchedThreads.length,
    unreadCount,
    waitingOnYouCount,
    attachmentCount: attachments.length,
    pastMeetingCount: pastMeetings.length,
    matchMode
  })

  return {
    eventId: input.event.id,
    eventTitle: input.event.title,
    attendeeEmails,
    attendees: Array.from(attendeeMap.values()).sort(
      (a, b) => b.waitingOnYouCount - a.waitingOnYouCount || b.threadCount - a.threadCount || a.name.localeCompare(b.name)
    ),
    recentThreads,
    attachments,
    pastMeetings,
    threadCount: allMatchedThreads.length,
    unreadCount,
    waitingOnYouCount,
    attachmentCount: attachments.length,
    pastMeetingCount: pastMeetings.length,
    summaryLine,
    matchMode
  }
}

export function buildEmailAttendeesDraft(
  event: Pick<MeetingPrepEventInput, 'title' | 'organizer' | 'attendees' | 'accountEmail'>,
  ownAccountEmails: Iterable<string> = []
): { to: string; subject: string; body: string } | null {
  const emails = collectExternalAttendeeEmails(event, ownAccountEmails)
  if (emails.length === 0) return null
  const cleanTitle = (event.title || 'Upcoming meeting').trim()
  return {
    to: emails.join(', '),
    subject: cleanTitle.toLowerCase().startsWith('re:') ? cleanTitle : `Re: ${cleanTitle}`,
    body: `Hi everyone,

Ahead of ${cleanTitle}:

`
  }
}

export function buildMeetingPrepBriefText(
  event: Pick<MeetingPrepEventInput, 'title' | 'startAt' | 'endAt'>,
  dossier: MeetingPrepDossier,
  locale?: string
): string {
  const lines: string[] = []
  const dateStr = new Date(event.startAt).toLocaleString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  lines.push(`Meeting Prep: ${event.title} (${dateStr})`)
  if (dossier.attendees.length > 0) {
    lines.push(`Attendees: ${dossier.attendees.map((a) => (a.name !== a.email ? `${a.name} <${a.email}>` : a.email)).join(', ')}`)
  }
  lines.push(`Summary: ${dossier.summaryLine}`)
  if (dossier.recentThreads.length > 0) {
    lines.push('')
    lines.push('Recent email threads:')
    for (const t of dossier.recentThreads) {
      const tag = t.waitingOnYou ? ' [Awaiting reply]' : !t.isRead ? ' [Unread]' : ''
      lines.push(`- ${t.subject}${tag} — ${t.snippet.slice(0, 120)}`)
    }
  }
  if (dossier.attachments.length > 0) {
    lines.push('')
    lines.push('Shared files:')
    for (const a of dossier.attachments) {
      lines.push(`- ${a.filename} (from ${a.senderName || a.senderEmail})`)
    }
  }
  return lines.join('\n')
}
