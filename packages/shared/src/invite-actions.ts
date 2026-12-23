import type { Account, CalendarEvent, CalendarInvite, Message } from './types'

/** This user's own answer to a meeting, as the invite card shows it. */
export type InviteAnswer = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'

const ANSWERS: ReadonlySet<string> = new Set(['ACCEPTED', 'TENTATIVE', 'DECLINED'])

/** Account types whose invites can be answered from EveryBox (the organizer is notified). */
export function accountSupportsRsvp(account: Pick<Account, 'provider' | 'isDemo'> | null | undefined): boolean {
  if (!account) return false
  return Boolean(
    account.isDemo ||
      account.provider === 'gmail' ||
      account.provider === 'imap' ||
      account.provider === 'microsoft' ||
      account.provider === 'outlook-local'
  )
}

export function isInviteCancelled(invite: Pick<CalendarInvite, 'status' | 'method' | 'removedFromMeeting'>): boolean {
  return invite.status === 'CANCELLED' || invite.method?.toUpperCase() === 'CANCEL' || Boolean(invite.removedFromMeeting)
}

const sameEmail = (a?: string, b?: string) => {
  const x = (a || '').trim().toLowerCase()
  return Boolean(x) && x === (b || '').trim().toLowerCase()
}

/** Maps an attendee status as stored on calendar events ('accepted', 'tentative', 'declined') to an answer. */
export function answerFromAttendeeStatus(status?: string): InviteAnswer | undefined {
  const s = (status || '').trim().toLowerCase()
  if (s === 'accepted') return 'ACCEPTED'
  if (s === 'tentative') return 'TENTATIVE'
  if (s === 'declined') return 'DECLINED'
  return undefined
}

/** This user's answer as the calendar event records it, when the event lists them. */
export function selfAnswerOnEvent(
  event: Pick<CalendarEvent, 'attendees'> | null | undefined,
  selfEmail: string | undefined
): InviteAnswer | undefined {
  if (!event || !selfEmail) return undefined
  const self = event.attendees?.find((a) => sameEmail(a.email, selfEmail) && !a.organizer)
  return answerFromAttendeeStatus(self?.status)
}

/**
 * An organizer's update that no longer lists this user, for a meeting whose calendar copy still does.
 * Invites sent to a group address never list the user, so the calendar copy must have listed them first.
 */
export function isRemovedFromMeeting(
  invite: Pick<CalendarInvite, 'method' | 'status' | 'attendees' | 'organizerEmail'>,
  calendarEvent: Pick<CalendarEvent, 'attendees' | 'organizer'> | null | undefined,
  selfEmail: string | undefined
): boolean {
  if (!selfEmail || !calendarEvent) return false
  const method = invite.method?.toUpperCase()
  if (method && method !== 'REQUEST') return false
  if (invite.status === 'CANCELLED') return false
  if (sameEmail(invite.organizerEmail, selfEmail) || sameEmail(calendarEvent.organizer?.email, selfEmail)) return false
  const listed = (invite.attendees || []).filter((a) => (a.email || '').includes('@'))
  if (listed.length === 0) return false
  if (listed.some((a) => sameEmail(a.email, selfEmail))) return false
  return (calendarEvent.attendees || []).some((a) => sameEmail(a.email, selfEmail))
}

const REPLY_SUBJECT = /^\s*(accepted|tentatively accepted|tentative|declined)\s*:/i

/**
 * The user's latest answer found in the conversation itself: their own meeting reply sent after the
 * invite (an iTIP REPLY, or an "Accepted:" / "Declined:" response another app sent for them). Anyone can
 * write the user's address into From, so a message outside Sent counts only when the mail server vouched for it.
 */
export function findOwnAnswerInThread(
  messages: Pick<Message, 'date' | 'isSent' | 'from' | 'subject' | 'calendarInvite' | 'senderVerified'>[],
  invite: Pick<CalendarInvite, 'uid'>,
  inviteDate: number,
  selfEmail: string | undefined
): InviteAnswer | undefined {
  let latest: { date: number; answer: InviteAnswer } | undefined
  for (const m of messages) {
    if (m.date < inviteDate) continue
    const fromSelf = m.isSent || (Boolean(m.senderVerified) && sameEmail(m.from?.email, selfEmail))
    if (!fromSelf) continue
    let answer: InviteAnswer | undefined
    const ci = m.calendarInvite
    if (ci && ci.method?.toUpperCase() === 'REPLY' && ANSWERS.has(ci.status || '')) {
      if (ci.uid && invite.uid && ci.uid !== invite.uid) continue
      answer = ci.status as InviteAnswer
    } else if (!ci || ci.method?.toUpperCase() === 'REPLY') {
      const match = REPLY_SUBJECT.exec(m.subject || '')
      if (match) {
        const word = match[1].toLowerCase()
        answer = word === 'declined' ? 'DECLINED' : word === 'accepted' ? 'ACCEPTED' : 'TENTATIVE'
      }
    }
    if (answer && (!latest || m.date >= latest.date)) latest = { date: m.date, answer }
  }
  return latest?.answer
}

export interface InviteCardActions {
  cancelled: boolean
  isOrganizer: boolean
  /** Show Accept / Maybe / Decline. */
  canRsvp: boolean
  /** Show "Remove from calendar". */
  canRemove: boolean
  /** Already taken off the calendar from this card. */
  removed: boolean
  /** The user's current answer, when known. */
  answer?: InviteAnswer
  /** Show the plain "On your calendar" badge (only while the meeting is unanswered). */
  showOnCalendar: boolean
}

/** Which actions and badges an invite card shows. One implementation for the desktop card and the phone. */
export function getInviteCardActions(opts: {
  invite: CalendarInvite
  account: Pick<Account, 'provider' | 'isDemo' | 'email'> | null | undefined
  linkedEvent?: Pick<CalendarEvent, 'source' | 'readOnly'> | null
  removed?: boolean
  threadAnswer?: InviteAnswer
}): InviteCardActions {
  const { invite, account, linkedEvent } = opts
  const removed = Boolean(opts.removed || invite.removedFromCalendar)
  const cancelled = isInviteCancelled(invite) || Boolean(invite.removedFromCalendar)
  const isOrganizer = Boolean(account && sameEmail(invite.organizerEmail, account.email))
  const method = invite.method?.toUpperCase()
  const isRequest = !method || method === 'REQUEST'
  const provider = account?.provider
  // Gmail and IMAP answer through the matched calendar event when there is one, so it must be one they can write
  const eventAllowsRsvp =
    !linkedEvent ||
    provider === 'outlook-local' ||
    Boolean(account?.isDemo) ||
    linkedEvent.source === 'google' ||
    linkedEvent.source === 'microsoft' ||
    linkedEvent.source === 'caldav' ||
    (linkedEvent.source === 'local' && !linkedEvent.readOnly && provider === 'imap')
  const canRsvp =
    accountSupportsRsvp(account) && isRequest && !cancelled && !invite.calendarMismatch && !isOrganizer && eventAllowsRsvp
  const canRemove =
    cancelled && !removed && !invite.calendarMismatch && Boolean(invite.calendarEventId || provider === 'outlook-local')
  const stored = ANSWERS.has(invite.status || '') ? (invite.status as InviteAnswer) : undefined
  const answer = cancelled || isOrganizer ? undefined : stored || opts.threadAnswer
  const showOnCalendar = Boolean(invite.calendarEventId && !invite.calendarMismatch && !cancelled && !answer)
  return { cancelled, isOrganizer, canRsvp, canRemove, removed, answer, showOnCalendar }
}
