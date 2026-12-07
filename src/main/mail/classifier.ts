import { getIcal } from '../calendar/ical-loader'
import type { CalendarInvite, EmailAddress } from '../../shared/types'
import { extractIcsVEventDetails } from '../calendar/calendar-utils'

// The functions that parse sender-controlled input have one implementation, shared with
// Android, so a fix lands in one place. Sorting into People or Updates and invite parsing
// (ical.js) are the desktop's own.
export {
  detectScamWarning,
  extractSignInCode,
  parseListUnsubscribe,
  stripTrackingPixels
} from '../../../packages/shared/src/classifier'

const AUTOMATED_LOCAL_PARTS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'notifications',
  'notification',
  'updates',
  'newsletter',
  'news',
  'digest',
  'billing',
  'receipts',
  'invoice',
  'invoices',
  'support',
  'alerts',
  'alert',
  'security',
  'automated',
  'mailer-daemon',
  'hello@',
  'team@',
  'marketing',
  'promo',
  'deals'
]

export function classifyCategory(opts: {
  from: EmailAddress
  subject: string
  hasListUnsubscribe: boolean
  isAutoSubmitted: boolean
  isSent: boolean
}): 'people' | 'updates' {
  if (opts.isSent) return 'people'
  if (opts.hasListUnsubscribe || opts.isAutoSubmitted) return 'updates'
  const emailLower = (opts.from.email || '').toLowerCase()
  const local = emailLower.split('@')[0] || ''
  for (const pat of AUTOMATED_LOCAL_PARTS) {
    if (pat.endsWith('@')) {
      if (emailLower.startsWith(pat)) return 'updates'
    } else if (local === pat || local.includes(pat)) {
      return 'updates'
    }
  }
  const subj = (opts.subject || '').toLowerCase()
  if (
    /\b(receipt|order confirm|your invoice|shipping update|out for delivery|verification code|sign-in code|security alert|digest|weekly summary|newsletter)\b/.test(
      subj
    )
  ) {
    return 'updates'
  }
  return 'people'
}

// Real invites are a few kilobytes; anything past this is not parsed
const MAX_INVITE_ICS_CHARS = 1024 * 1024

export function parseIcsInvite(rawIcs: string, accountEmail?: string): CalendarInvite | undefined {
  if (rawIcs.length > MAX_INVITE_ICS_CHARS) return undefined
  try {
    const ical = getIcal()
    const jcal = ical.parse(rawIcs)
    const comp = new ical.Component(jcal)
    const vevent = comp.getFirstSubcomponent('vevent')
    if (!vevent) return undefined
    const details = extractIcsVEventDetails(vevent)
    if (!details) return undefined

    const methodVal = comp.getFirstPropertyValue('method')
    const method = methodVal ? String(methodVal).toUpperCase() : undefined

    let status: CalendarInvite['status'] = 'NEEDS-ACTION'
    if (method === 'CANCEL' || details.status === 'cancelled') {
      status = 'CANCELLED'
    } else if (accountEmail) {
      const selfAtt = details.attendees.find(
        (a) => a.email && a.email.toLowerCase() === accountEmail.toLowerCase()
      )
      if (selfAtt?.status === 'accepted') status = 'ACCEPTED'
      else if (selfAtt?.status === 'declined') status = 'DECLINED'
      else if (selfAtt?.status === 'tentative') status = 'TENTATIVE'
    }

    return {
      uid: details.uid || `ics-${Date.now()}`,
      summary: details.title === '(No title)' ? 'Calendar Invitation' : details.title,
      description: details.description || undefined,
      descriptionHtml: details.descriptionHtml,
      location: details.location || undefined,
      meetingUrl: details.meetingUrl,
      startIso: new Date(details.startAt).toISOString(),
      endIso: new Date(details.endAt).toISOString(),
      allDay: details.allDay,
      organizerEmail: details.organizer?.email || undefined,
      organizerName: details.organizer?.name || undefined,
      attendees: details.attendees.length > 0 ? details.attendees : undefined,
      attachments: details.attachments.length > 0 ? details.attachments : undefined,
      method,
      status,
      rawIcs
    }
  } catch {
    return undefined
  }
}
