import type { Account, CalendarEvent, CalendarInvite } from '../../shared/types'

export interface MainProcessConfirmPrompt {
  message: string
  detail: string
  confirmLabel: string
}

const REMOTE_SOURCES = new Set<CalendarEvent['source']>(['google', 'microsoft', 'caldav'])

// Outlook does this by itself, whoever asks for the deletion
function outlookTellsGuests(event: CalendarEvent, account: Account): string {
  const isOrganizer = event.organizer?.email.toLowerCase() === account.email.toLowerCase()
  return event.source === 'microsoft' && isOrganizer && event.attendees.length > 0 ? ' Outlook tells the guests that it is cancelled.' : ''
}

function calendarProviderLabel(source: CalendarEvent['source']): string {
  if (source === 'google') return 'Google Calendar'
  if (source === 'caldav') return 'CalDAV'
  if (source === 'microsoft') return 'Outlook'
  return 'your calendar'
}

/**
 * Returns a native confirmation prompt when deleting a calendar event touches a remote
 * Google Calendar or CalDAV server (or null for local/demo/read-only events).
 */
export function buildRemoteCalendarDeletePrompt(opts: {
  event: CalendarEvent
  account: Account | null
  caldavSeriesCount?: number
  /** The other dates of a CalDAV series stay */
  onlyThisDate?: boolean
}): MainProcessConfirmPrompt | null {
  const { event, account, caldavSeriesCount = 0, onlyThisDate = false } = opts
  if (event.readOnly) return null
  if (!account || account.isDemo) return null
  if (!REMOTE_SOURCES.has(event.source)) return null

  const title = (event.title || 'Untitled event').trim().slice(0, 80)
  const provider = calendarProviderLabel(event.source)
  const isCalDavSeries = event.source === 'caldav' && Boolean(event.caldavObjectUrl) && caldavSeriesCount > 1

  if (isCalDavSeries && onlyThisDate) {
    return {
      message: `Delete this date of "${title}"?`,
      detail: `The other dates stay. This date will be deleted from ${account.email} (${provider}) on the server too. This cannot be undone.`,
      confirmLabel: 'Delete this date'
    }
  }
  if (isCalDavSeries) {
    return {
      message: `Delete the entire recurring series "${title}"?`,
      detail: `Deleting this CalDAV event removes all ${caldavSeriesCount} occurrences from ${account.email} (${provider}) on the server. This cannot be undone.`,
      confirmLabel: 'Delete series'
    }
  }

  return {
    message: `Delete "${title}" from ${provider}?`,
    detail: `This will delete the event from ${account.email} (${provider}) on the server too.${outlookTellsGuests(event, account)} This cannot be undone.`,
    confirmLabel: 'Delete event'
  }
}

/**
 * Builds one combined native confirmation prompt for a single- or multi-account calendar delete.
 * Returns null if none of the targeted events live on a remote Google Calendar or CalDAV server.
 */
export function buildRemoteCalendarBatchDeletePrompt(
  items: Array<{
    event: CalendarEvent
    account: Account | null
    caldavSeriesCount?: number
    onlyThisDate?: boolean
  }>
): MainProcessConfirmPrompt | null {
  const remoteItems = items.filter(
    ({ event, account }) =>
      !event.readOnly &&
      Boolean(account && !account.isDemo) &&
      REMOTE_SOURCES.has(event.source)
  )
  if (remoteItems.length === 0) return null
  if (remoteItems.length === 1) {
    return buildRemoteCalendarDeletePrompt(remoteItems[0])
  }

  const title = (remoteItems[0].event.title || 'Untitled event').trim().slice(0, 80)
  const destinations = Array.from(
    new Set(
      remoteItems.map(({ event, account }) => `${account!.email} (${calendarProviderLabel(event.source)})`)
    )
  )
  const seriesItems = remoteItems.filter(
    ({ event, caldavSeriesCount = 0, onlyThisDate }) =>
      !onlyThisDate &&
      event.source === 'caldav' && Boolean(event.caldavObjectUrl) && caldavSeriesCount > 1
  )
  const seriesNote =
    seriesItems.length > 0
      ? ' Deleting a recurring CalDAV event removes all occurrences in its series.'
      : ''

  return {
    message: `Delete "${title}" from ${remoteItems.length} remote calendars?`,
    detail: `This will delete the event from ${destinations.join(', ')} on the server too.${seriesNote}${remoteItems.map(({ event, account }) => outlookTellsGuests(event, account!)).find(Boolean) ?? ''} This cannot be undone.`,
    confirmLabel: `Delete from ${remoteItems.length} calendars`
  }
}

/**
 * Returns a native confirmation prompt when removing a cancelled invite touches a remote
 * Google Calendar, CalDAV, or Classic Outlook calendar (or null for local/demo events).
 */
export function buildCancelledInviteRemovePrompt(opts: {
  invite: CalendarInvite
  account: Account | null
  storedEvent: CalendarEvent | null
  caldavSeriesCount?: number
}): MainProcessConfirmPrompt | null {
  const { invite, account, storedEvent, caldavSeriesCount = 0 } = opts
  if (!account || account.isDemo) return null
  if (invite.status !== 'CANCELLED' && invite.method?.toUpperCase() !== 'CANCEL') return null
  if (invite.calendarMismatch) return null

  const title = (storedEvent?.title || invite.summary || 'Untitled meeting').trim().slice(0, 80)
  const what = invite.removedFromMeeting ? 'meeting you were removed from' : 'cancelled meeting'

  if (account.provider === 'outlook-local') {
    return {
      message: `Remove "${title}" from Classic Outlook?`,
      detail: `This removes the ${what} from Classic Outlook (${account.email}). This cannot be undone.`,
      confirmLabel: 'Remove from calendar'
    }
  }

  if (!storedEvent || storedEvent.readOnly) return null
  if (!REMOTE_SOURCES.has(storedEvent.source)) return null

  const provider = calendarProviderLabel(storedEvent.source)
  const isCalDavSeries =
    storedEvent.source === 'caldav' && Boolean(storedEvent.caldavObjectUrl) && caldavSeriesCount > 1

  return {
    message: `Remove "${title}" from ${provider}?`,
    detail: isCalDavSeries
      ? `This removes all ${caldavSeriesCount} occurrences of this cancelled CalDAV series from ${account.email} (${provider}) on the server. This cannot be undone.`
      : `This removes the ${what} from ${account.email} (${provider}) on the server too. This cannot be undone.`,
    confirmLabel: 'Remove from calendar'
  }
}
