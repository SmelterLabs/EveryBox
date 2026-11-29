import ICAL from 'ical.js'
import type { CalendarInvite } from '../../shared/types'
import { extractIcsVEventDetails } from '../calendar/calendar-utils'

// Desktop and Android share one classifier; only invite parsing (ical.js) is desktop-only
export {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseListUnsubscribe,
  stripTrackingPixels
} from '../../../packages/shared/src/classifier'

// Real invites are a few kilobytes; anything past this is not parsed
const MAX_INVITE_ICS_CHARS = 1024 * 1024

export function parseIcsInvite(rawIcs: string, accountEmail?: string): CalendarInvite | undefined {
  if (rawIcs.length > MAX_INVITE_ICS_CHARS) return undefined
  try {
    const jcal = ICAL.parse(rawIcs)
    const comp = new ICAL.Component(jcal)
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
