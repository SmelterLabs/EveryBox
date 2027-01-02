import React, { useMemo } from 'react'
import {
  Calendar as CalendarIcon,
  Check,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  HelpCircle,
  MapPin,
  Paperclip,
  UserCheck,
  Users,
  X as XIcon
} from 'lucide-react'
import { AccountBadge } from '../AccountIcon'
import { MeetingPrepCard } from './MeetingPrepCard'
import type { Account } from '../../../../shared/types'
import {
  formatEventSchedule,
  getOrganizerInfo,
  getUserRsvpInfo,
  meetingLinkHost,
  parseRichDescription,
  type MergedCalendarEvent,
  type RichTextSegment,
  type RsvpResponse
} from './eventUtils'
import { formatLinkPreviewTitle, normalizeAnchorHttpHref } from '../../utils/linkify'

interface EventDetailContentProps {
  item: MergedCalendarEvent
  variant: 'pane' | 'modal'
  accounts?: Account[]
  onCopy: (text: string, message: string) => void
  onOpenExternal: (url: string) => void
  onOpenThread?: (threadId: string) => void
  onEmailAttendees?: (draft: { accountId: string; to: string; subject: string; body: string }) => void
  onRsvp?: (item: MergedCalendarEvent, response: RsvpResponse) => Promise<void> | void
  rsvpPending?: RsvpResponse | null
}

// The same check as for links in mail: an address that pretends to go somewhere else does not open
function safeUrl(url: string): string | null {
  return /^https?:/i.test(url.trim()) ? normalizeAnchorHttpHref(url) : url
}

function renderSegments(
  segments: RichTextSegment[],
  onOpenExternal: (url: string) => void
): React.ReactNode {
  return segments.map((seg, idx) => {
    if (seg.type !== 'link') return <React.Fragment key={idx}>{seg.text}</React.Fragment>
    const url = safeUrl(seg.url)
    const title = formatLinkPreviewTitle(seg.url) || seg.url
    if (!url) {
      return (
        <span key={idx} title={title} className="break-all line-through" style={{ color: 'var(--text-muted)' }}>
          {seg.label}
        </span>
      )
    }
    return (
      <button
        key={idx}
        type="button"
        onClick={() => onOpenExternal(url)}
        title={title}
        className="inline cursor-pointer break-all text-left underline decoration-1 underline-offset-2 transition hover:opacity-80"
        style={{ color: 'var(--accent-text)' }}
      >
        {seg.label}
      </button>
    )
  })
}

function getRsvpStyle(status?: string): { label: string; color: string; bg: string } | null {
  switch (status) {
    case 'accepted':
      return {
        label: 'Accepted',
        color: 'var(--success)',
        bg: 'color-mix(in srgb, var(--success) 13%, transparent)'
      }
    case 'declined':
      return {
        label: 'Declined',
        color: 'var(--danger)',
        bg: 'color-mix(in srgb, var(--danger) 13%, transparent)'
      }
    case 'tentative':
      return {
        label: 'Maybe',
        color: 'var(--accent-text)',
        bg: 'var(--accent-soft)'
      }
    case 'needsAction':
    case 'needs-action':
      return {
        label: 'Awaiting',
        color: 'var(--text-muted)',
        bg: 'var(--bg-hover)'
      }
    default:
      return null
  }
}

export const EventDetailContent: React.FC<EventDetailContentProps> = ({
  item,
  variant,
  accounts,
  onCopy,
  onOpenExternal,
  onOpenThread,
  onEmailAttendees,
  onRsvp,
  rsvpPending = null
}) => {
  const ev = item.primary
  const schedule = useMemo(() => formatEventSchedule(ev), [ev])
  const organizer = useMemo(() => getOrganizerInfo(ev), [ev])
  const rsvpInfo = useMemo(() => getUserRsvpInfo(item), [item])
  const attachments = ev.attachments || []
  // Google and Microsoft give a link to their own page for the event. Any other is what the event's author wrote.
  const eventLink = ev.htmlLink ? safeUrl(ev.htmlLink) : null
  const eventLinkHost = eventLink ? meetingLinkHost(eventLink) : ''
  const isProviderLink =
    (ev.source === 'google' && /^(?:www|calendar)\.google\.com$/.test(eventLinkHost)) ||
    (ev.source === 'microsoft' && /^outlook\.(?:live|office|office365)\.com$/.test(eventLinkHost))

  const descriptionSource = ev.descriptionHtml || ev.description || ''
  const richLines = useMemo(() => parseRichDescription(descriptionSource), [descriptionSource])

  const locationLines = useMemo(() => {
    if (!ev.location || !ev.location.trim()) return []
    return parseRichDescription(ev.location.trim())
  }, [ev.location])

  const rsvpCounts = useMemo(() => {
    let accepted = 0
    let tentative = 0
    let declined = 0
    for (const att of ev.attendees) {
      if (att.status === 'accepted') accepted++
      else if (att.status === 'tentative') tentative++
      else if (att.status === 'declined') declined++
    }
    return { accepted, tentative, declined }
  }, [ev.attendees])

  const isPane = variant === 'pane'

  return (
    <div
      className={
        isPane
          ? 'grid grid-cols-1 gap-4 px-5 py-3.5 lg:grid-cols-[minmax(0,1.45fr)_minmax(270px,1fr)] lg:gap-5'
          : 'grid grid-cols-1 gap-5 px-6 py-5 lg:grid-cols-[minmax(0,1.5fr)_minmax(260px,1fr)]'
      }
    >
      {/* Left column: Schedule, Meeting link, Location, Agenda & Notes, Attachments */}
      <div className={isPane ? 'min-w-0 space-y-3.5' : 'min-w-0 space-y-4'}>
        {/* Schedule row */}
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5"
          style={{
            background: 'var(--bg-main)',
            borderColor: 'var(--border-subtle)'
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Clock size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
            <div className="min-w-0 text-[12.5px] leading-snug">
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                {schedule.dateLabel}
              </span>
              <span className="mx-1.5" style={{ color: 'var(--text-muted)' }}>
                ·
              </span>
              <span className="tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                {schedule.timeLabel}
              </span>
              {!ev.allDay && (
                <span
                  className="ml-2 inline-block rounded-md px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums"
                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                >
                  {schedule.durationLabel}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Location */}
        {ev.location && ev.location.trim() && (
          <div
            className="flex items-start justify-between gap-2.5 rounded-xl border px-3.5 py-2.5"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <MapPin size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
              <div className="min-w-0 text-[12.5px] leading-snug" style={{ color: 'var(--text-primary)' }}>
                {locationLines.map((line, i) => (
                  <div key={i} className="break-words">
                    {renderSegments(line.segments, onOpenExternal)}
                  </div>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onCopy(ev.location!.trim(), 'Copied location')}
              className="shrink-0 rounded-md p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              title="Copy location"
            >
              <Copy size={12} />
            </button>
          </div>
        )}

        {/* Agenda & Notes */}
        <div
          className="rounded-xl border px-3.5 py-3"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          <div
            className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.04em]"
            style={{ color: 'var(--text-muted)' }}
          >
            <FileText size={12} />
            Agenda &amp; Notes
          </div>
          {richLines.length > 0 ? (
            <div
              className="max-w-[72ch] space-y-1 text-[13px] leading-[1.58] break-words"
              style={{ color: 'var(--text-secondary)' }}
            >
              {richLines.map((line, idx) => {
                const isBlank =
                  !line.isBullet &&
                  line.segments.every((s) => s.type === 'text' && s.text.trim().length === 0)
                if (isBlank) return <div key={idx} className="h-2" />
                if (line.isBullet) {
                  return (
                    <div key={idx} className="flex items-start gap-2 pl-1">
                      <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full" style={{ background: 'var(--text-muted)' }} />
                      <span className="min-w-0 flex-1">{renderSegments(line.segments, onOpenExternal)}</span>
                    </div>
                  )
                }
                return (
                  <div key={idx}>{renderSegments(line.segments, onOpenExternal)}</div>
                )
              })}
            </div>
          ) : (
            <div className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              No agenda or notes included.
            </div>
          )}
        </div>

        {/* Attachments */}
        {attachments.length > 0 && (
          <div
            className="rounded-xl border px-3.5 py-3"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            <div
              className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.04em]"
              style={{ color: 'var(--text-muted)' }}
            >
              <Paperclip size={12} />
              Attachments ({attachments.length})
            </div>
            <div className="flex flex-wrap gap-2">
              {attachments.map((att, idx) => (
                <button
                  key={`${att.fileUrl}-${idx}`}
                  type="button"
                  disabled={!safeUrl(att.fileUrl)}
                  onClick={() => onOpenExternal(safeUrl(att.fileUrl)!)}
                  title={formatLinkPreviewTitle(att.fileUrl) || att.fileUrl}
                  className="inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:line-through disabled:opacity-60"
                  style={{
                    background: 'var(--bg-elevated)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--text-primary)'
                  }}
                >
                  <Paperclip size={12} style={{ color: 'var(--accent)' }} />
                  <span className="max-w-[240px] truncate">{att.title || 'Attachment'}</span>
                  <ExternalLink size={11} style={{ color: 'var(--text-muted)' }} />
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Zero-Cloud Meeting Prep Dossier */}
        <MeetingPrepCard
          item={item}
          variant={variant}
          accounts={accounts}
          onOpenThread={onOpenThread}
          onEmailAttendees={onEmailAttendees}
          onCopy={onCopy}
        />
      </div>

      {/* Right column: Calendars, Organizer, Attendees, External link */}
      <div className={isPane ? 'min-w-0 space-y-3.5' : 'min-w-0 space-y-4'}>
        {/* Calendars & Accounts */}
        <div
          className="rounded-xl border px-3.5 py-3"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span
              className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.04em]"
              style={{ color: 'var(--text-muted)' }}
            >
              <CalendarIcon size={12} />
              Calendar{item.occurrences.length > 1 ? 's' : ''}
            </span>
            {eventLinkHost && (
              <button
                type="button"
                onClick={() => onOpenExternal(eventLink!)}
                title={`Opens ${eventLinkHost}`}
                className="inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
                style={{ color: 'var(--accent-text)' }}
              >
                {isProviderLink ? 'Open in provider' : `Open ${eventLinkHost}`} <ExternalLink size={10} />
              </button>
            )}
          </div>
          <div className="space-y-1.5">
            {item.occurrences.map((occ, idx) => (
              <div key={`${occ.email}-${idx}`} className="flex items-center gap-2 text-[12.5px]">
                <AccountBadge icon={occ.icon} color={occ.color} size="xs" />
                <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                  {occ.calendarName}
                </span>
                <span className="truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {occ.email}
                </span>
              </div>
            ))}
          </div>

          {organizer && (
            <div
              className="mt-2.5 flex items-center gap-2 border-t pt-2.5 text-[12px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <UserCheck size={12} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
              <span style={{ color: 'var(--text-muted)' }}>Organizer:</span>
              <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                {organizer.name || organizer.email}
              </span>
              {organizer.name && organizer.email && (
                <span className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  ({organizer.email})
                </span>
              )}
            </div>
          )}
        </div>

        {/* Attendees */}
        <div
          className="rounded-xl border px-3.5 py-3"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span
              className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.04em]"
              style={{ color: 'var(--text-muted)' }}
            >
              <Users size={12} />
              Attendees ({ev.attendees.length})
            </span>
            {ev.attendees.length > 0 && (
              <div className="flex items-center gap-2 text-[10.5px] font-medium tabular-nums">
                {rsvpCounts.accepted > 0 && (
                  <span style={{ color: 'var(--success)' }}>{rsvpCounts.accepted} yes</span>
                )}
                {rsvpCounts.tentative > 0 && (
                  <span style={{ color: 'var(--accent-text)' }}>{rsvpCounts.tentative} maybe</span>
                )}
                {rsvpCounts.declined > 0 && (
                  <span style={{ color: 'var(--danger)' }}>{rsvpCounts.declined} no</span>
                )}
              </div>
            )}
          </div>

          {rsvpInfo.isInvited && rsvpInfo.canRespond && onRsvp && (
            <div
              className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
              role="group"
              aria-label="Respond to invitation"
            >
              <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                Going?
              </span>
              <div className="flex items-center gap-1.5">
                {(
                  [
                    {
                      value: 'accepted' as RsvpResponse,
                      label: 'Yes',
                      icon: <Check size={12} />,
                      activeColor: 'var(--success)',
                      activeBg: 'color-mix(in srgb, var(--success) 16%, transparent)',
                      activeBorder: 'color-mix(in srgb, var(--success) 45%, transparent)'
                    },
                    {
                      value: 'tentative' as RsvpResponse,
                      label: 'Maybe',
                      icon: <HelpCircle size={12} />,
                      activeColor: 'var(--accent-text)',
                      activeBg: 'var(--accent-soft)',
                      activeBorder: 'color-mix(in srgb, var(--accent) 45%, transparent)'
                    },
                    {
                      value: 'declined' as RsvpResponse,
                      label: 'No',
                      icon: <XIcon size={12} />,
                      activeColor: 'var(--danger)',
                      activeBg: 'color-mix(in srgb, var(--danger) 15%, transparent)',
                      activeBorder: 'color-mix(in srgb, var(--danger) 45%, transparent)'
                    }
                  ] as const
                ).map((opt) => {
                  const isActive = rsvpInfo.currentStatus === opt.value
                  const isBusy = rsvpPending !== null
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={isBusy}
                      aria-pressed={isActive}
                      onClick={() => void onRsvp(item, opt.value)}
                      className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11.5px] font-semibold transition hover:bg-[var(--bg-hover)] disabled:opacity-55"
                      style={{
                        color: isActive ? opt.activeColor : 'var(--text-primary)',
                        background: isActive ? opt.activeBg : 'var(--bg-main)',
                        borderColor: isActive ? opt.activeBorder : 'var(--border-strong)'
                      }}
                    >
                      {opt.icon}
                      <span>{rsvpPending === opt.value ? 'Saving…' : opt.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {ev.attendees.length > 0 ? (
            <div className={`space-y-1.5 overflow-y-auto pr-0.5 ${isPane ? 'max-h-[180px]' : 'max-h-[280px]'}`}>
              {ev.attendees.map((att, idx) => {
                const label = att.name || att.email
                const rsvp = getRsvpStyle(att.status)
                return (
                  <div
                    key={`${att.email}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12px]"
                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                          {label}
                        </span>
                        {att.organizer && (
                          <span
                            className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide"
                            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                          >
                            Organizer
                          </span>
                        )}
                        {att.optional && !att.organizer && (
                          <span
                            className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium"
                            style={{ background: 'var(--bg-hover)', color: 'var(--text-muted)' }}
                          >
                            Optional
                          </span>
                        )}
                      </div>
                      {att.name && att.email && (
                        <div className="truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {att.email}
                        </div>
                      )}
                    </div>
                    {rsvp && (
                      <span
                        className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={{ color: rsvp.color, background: rsvp.bg }}
                      >
                        {rsvp.label}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              No other attendees listed.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
