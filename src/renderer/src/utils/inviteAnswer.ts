import type { CalendarRsvpStatus, Message } from '../../../shared/types'
import { useAppStore } from '../store/useAppStore'

type InviteMessage = Pick<Message, 'id' | 'threadId'>

const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message) || fallback

async function showChange(message: InviteMessage): Promise<void> {
  const { selectThread, selectedThread, refreshTodayEvents } = useAppStore.getState()
  if (selectedThread?.id === message.threadId) await selectThread(message.threadId)
  await refreshTodayEvents()
}

/** Answers the organizer, and says what happened. */
export async function answerInvite(message: InviteMessage, response: CalendarRsvpStatus): Promise<void> {
  const { showToast } = useAppStore.getState()
  try {
    const res = await window.glassmail.respondToInvite(message.threadId, message.id, response)
    if (!res.ok) {
      showToast(res.error || 'Could not send your answer', undefined, 10_000)
      return
    }
    await showChange(message)
    const label = { accepted: 'Accepted invite', tentative: 'Responded Maybe to invite', declined: 'Declined invite' }[response]
    if (res.calendarError) showToast(`${label}. ${res.calendarError}`, undefined, 10_000)
    else showToast(label, undefined, 3000)
  } catch (err) {
    showToast(errorText(err, 'Could not send your answer'), undefined, 10_000)
  }
}

/** Puts the meeting on the calendar without answering. */
export async function addInvite(message: InviteMessage): Promise<void> {
  const { showToast } = useAppStore.getState()
  try {
    const res = await window.glassmail.addInviteToCalendar(message.threadId, message.id)
    if (!res.ok) {
      showToast(res.error || 'Could not add invite to your calendar', undefined, 10_000)
      return
    }
    await showChange(message)
    showToast('Added invite to your combined calendar')
  } catch (err) {
    showToast(errorText(err, 'Could not add invite to your calendar'), undefined, 10_000)
  }
}
