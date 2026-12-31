import React, { useState } from 'react'
import { Calendar, Check } from 'lucide-react'
import { findOwnAnswerInThread, getInviteCardActions } from '../../../../../packages/shared/src/invite-actions'
import { regionLocale } from '../../../../shared/region'
import type { Message } from '../../../../shared/types'
import { useAppStore } from '../../store/useAppStore'
import { addInvite, answerInvite } from '../../utils/inviteAnswer'

interface ShellInviteCardProps {
  message: Message
  threadMessages: Message[]
  /** The look's own colors and corners */
  accent: string
  buttonBg: string
  buttonText: string
  background: string
  border: string
  muted: string
  rounded: string
}

/** A meeting invitation in the Outlook Classic and Gmail looks. */
export const ShellInviteCard: React.FC<ShellInviteCardProps> = (p) => {
  const [busy, setBusy] = useState(false)
  const account = useAppStore((s) => s.accounts.find((a) => a.id === p.message.accountId))
  const invite = p.message.calendarInvite!
  const actions = getInviteCardActions({
    invite,
    account,
    threadAnswer: findOwnAnswerInThread(p.threadMessages, invite, p.message.date, account?.email)
  })
  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    await action()
    setBusy(false)
  }
  const plain: React.CSSProperties = { border: `1px solid ${p.border}` }
  const main: React.CSSProperties = { border: '1px solid transparent', background: p.buttonBg, color: p.buttonText }
  const buttonClass = `inline-flex items-center gap-1 px-3 py-1 text-[12px] font-semibold transition hover:opacity-90 disabled:opacity-50 ${p.rounded}`

  return (
    <div
      className={`mt-3 flex flex-wrap items-center justify-between gap-3 border p-3 ${p.rounded === 'rounded-full' ? 'rounded-xl' : p.rounded}`}
      style={{ background: p.background, borderColor: p.border }}
    >
      <div className="flex items-center gap-2.5">
        <Calendar size={16} style={{ color: p.accent }} />
        <div>
          <div className={`text-[12.5px] font-semibold ${actions.cancelled ? 'line-through' : ''}`}>{invite.summary}</div>
          <div className="text-[11.5px]" style={{ color: p.muted }}>
            {actions.cancelled ? 'Cancelled' : new Date(invite.startIso).toLocaleString(regionLocale())}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {actions.canRsvp &&
          (
            [
              ['accepted', 'ACCEPTED', 'Accept'],
              ['tentative', 'TENTATIVE', 'Maybe'],
              ['declined', 'DECLINED', 'Decline']
            ] as const
          ).map(([response, status, label]) => {
            const chosen = actions.answer === status
            return (
              <button
                key={response}
                type="button"
                disabled={busy}
                aria-pressed={chosen}
                title={chosen ? `Your answer: ${label}` : `${label} and tell the organizer`}
                onClick={() => void run(() => answerInvite(p.message, response))}
                className={buttonClass}
                style={chosen || (!actions.answer && response === 'accepted') ? main : plain}
              >
                {chosen && <Check size={12} aria-hidden="true" />}
                {label}
              </button>
            )
          })}
        {!actions.cancelled && !invite.calendarEventId && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => addInvite(p.message))}
            className={buttonClass}
            style={actions.canRsvp ? plain : main}
          >
            Add to calendar
          </button>
        )}
      </div>
    </div>
  )
}
