import React, { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Briefcase,
  Clock,
  Copy,
  Mail,
  Paperclip,
  ArrowUpRight
} from 'lucide-react'
import {
  buildEmailAttendeesDraft,
  buildMeetingPrepBriefText,
  type MeetingPrepAttachment,
  type MeetingPrepDossier
} from '../../../../../packages/shared/src/meeting-prep'
import type { Account } from '../../../../shared/types'
import { regionLocale } from '../../../../shared/region'
import { useAppStore } from '../../store/useAppStore'
import { AccountBadge } from '../AccountIcon'
import type { MergedCalendarEvent } from './eventUtils'

interface MeetingPrepCardProps {
  item: MergedCalendarEvent
  variant: 'pane' | 'modal'
  accounts?: Account[]
  onOpenThread?: (threadId: string) => void
  onEmailAttendees?: (draft: { accountId: string; to: string; subject: string; body: string }) => void
  onCopy: (text: string, message: string) => void
}

function formatShortSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatShortDate(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })
  }
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString(
    regionLocale(),
    sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }
  )
}

export const MeetingPrepCard: React.FC<MeetingPrepCardProps> = ({
  item,
  variant,
  accounts,
  onOpenThread,
  onEmailAttendees,
  onCopy
}) => {
  const ev = item.primary
  const { activeAccountIds, showToast } = useAppStore(
    useShallow((s) => ({
      activeAccountIds: s.activeAccountIds,
      showToast: s.showToast
    }))
  )
  const activeAccountIdsKey = activeAccountIds.join(',')
  const [dossier, setDossier] = useState<MeetingPrepDossier | null>(null)
  const [loading, setLoading] = useState(true)
  const [openingAttId, setOpeningAttId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setDossier(null)
    const api = window.glassmail
    if (!api || typeof api.getMeetingPrep !== 'function') {
      setLoading(false)
      return
    }
    const scoped = activeAccountIds.length > 0 ? activeAccountIds : undefined
    void api
      .getMeetingPrep(ev.id, scoped)
      .then((res) => {
        if (!cancelled) {
          setDossier(res)
          setLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [ev.id, activeAccountIdsKey])

  const ownEmails = useMemo(
    () => (accounts && accounts.length > 0 ? accounts.map((a) => a.email) : [ev.accountEmail]),
    [accounts, ev.accountEmail]
  )

  const emailDraft = useMemo(() => buildEmailAttendeesDraft(ev, ownEmails), [ev, ownEmails])

  const handleOpenAttachment = async (att: MeetingPrepAttachment) => {
    if (openingAttId) return
    setOpeningAttId(att.id)
    try {
      showToast(`Opening ${att.filename}…`, undefined, 2500)
      const res = await window.glassmail.openAttachment({
        accountId: att.accountId,
        filename: att.filename,
        mimeType: att.mimeType,
        localPath: att.localPath,
        remoteMessageId: att.remoteMessageId,
        remoteAttachmentId: att.remoteAttachmentId,
        folderRole: att.folderRole,
        folderName: att.folderName
      })
      if (!res.ok) {
        showToast(res.error || `Could not open ${att.filename}`, undefined, 4500)
        if (onOpenThread) onOpenThread(att.threadId)
      }
    } catch {
      showToast(`Could not open ${att.filename}`, undefined, 4500)
    } finally {
      setOpeningAttId(null)
    }
  }

  const maxThreadsShown = variant === 'modal' ? 6 : 4
  const maxAttsShown = variant === 'modal' ? 6 : 4
  const hasAnyContext = Boolean(
    dossier && (dossier.recentThreads.length > 0 || dossier.attachments.length > 0 || dossier.pastMeetings.length > 0)
  )

  // Keep solo/personal calendar blocks visually calm: hide empty prep box completely when there are no attendees or context
  if (loading && !emailDraft) {
    return null
  }
  if (!loading && !hasAnyContext) {
    if (!emailDraft || !onEmailAttendees) return null
    return (
      <div
        data-testid="meeting-prep-card"
        className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
      >
        <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
          No prior threads with attendees yet
        </span>
        <button
          type="button"
          onClick={() =>
            onEmailAttendees({
              accountId: ev.accountId,
              to: emailDraft.to,
              subject: emailDraft.subject,
              body: emailDraft.body
            })
          }
          className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          title="Compose email to meeting attendees"
        >
          <Mail size={11} style={{ color: 'var(--accent)' }} />
          Email attendees
        </button>
      </div>
    )
  }

  return (
    <div
      data-testid="meeting-prep-card"
      className="rounded-xl border px-3.5 py-3"
      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.04em]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Briefcase size={12} style={{ color: 'var(--accent)' }} />
            Meeting prep
          </span>
          {!loading && dossier && hasAnyContext && (
            <span
              className="truncate rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums"
              style={{
                background: dossier.waitingOnYouCount > 0 ? 'var(--warning-soft)' : 'var(--bg-elevated)',
                color: dossier.waitingOnYouCount > 0 ? 'var(--warning)' : 'var(--text-secondary)'
              }}
            >
              {dossier.summaryLine}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {emailDraft && onEmailAttendees && (
            <button
              type="button"
              onClick={() =>
                onEmailAttendees({
                  accountId: ev.accountId,
                  to: emailDraft.to,
                  subject: emailDraft.subject,
                  body: emailDraft.body
                })
              }
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              title="Compose email to meeting attendees"
            >
              <Mail size={11} style={{ color: 'var(--accent)' }} />
              Email attendees
            </button>
          )}
          {dossier && hasAnyContext && (
            <button
              type="button"
              onClick={() =>
                onCopy(buildMeetingPrepBriefText(ev, dossier, regionLocale()), 'Copied meeting prep brief')
              }
              className="rounded-md p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              title="Copy meeting prep brief"
            >
              <Copy size={12} />
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Gathering local mail &amp; files…
        </div>
      ) : dossier ? (
        <div className="space-y-2.5">
          {dossier.recentThreads.length > 0 && (
            <div className="space-y-1">
              {dossier.recentThreads.slice(0, maxThreadsShown).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onOpenThread?.(t.id)}
                  className="group flex w-full items-start justify-between gap-2.5 rounded-lg border px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <span className="mt-1 shrink-0">
                      <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {!t.isRead && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: 'var(--accent)' }}
                            aria-label="Unread"
                          />
                        )}
                        <span
                          className={`truncate text-[12.5px] ${!t.isRead ? 'font-semibold' : 'font-medium'}`}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {t.subject}
                        </span>
                        {t.waitingOnYou && (
                          <span
                            className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold"
                            style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
                          >
                            Awaiting reply
                          </span>
                        )}
                      </div>
                      {t.snippet && (
                        <div
                          className="mt-0.5 truncate text-[11.5px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t.snippet}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 pt-0.5">
                    <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {formatShortDate(t.lastMessageAt)}
                    </span>
                    <ArrowUpRight
                      size={12}
                      className="opacity-0 transition group-hover:opacity-100"
                      style={{ color: 'var(--accent-text)' }}
                    />
                  </div>
                </button>
              ))}
            </div>
          )}

          {dossier.attachments.length > 0 && (
            <div>
              <div
                className="mb-1.5 flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-[0.04em]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Paperclip size={11} />
                Shared files ({dossier.attachments.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {dossier.attachments.slice(0, maxAttsShown).map((att) => (
                  <button
                    key={att.id}
                    type="button"
                    disabled={openingAttId === att.id}
                    onClick={() => void handleOpenAttachment(att)}
                    title={`Open ${att.filename} · from ${att.senderName || att.senderEmail} (${att.threadSubject})`}
                    className="inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    <Paperclip size={11} className="shrink-0" style={{ color: 'var(--accent)' }} />
                    <span className="truncate">{att.filename}</span>
                    {att.size > 0 && (
                      <span className="shrink-0 text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {formatShortSize(att.size)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {dossier.pastMeetings.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t pt-2 text-[11.5px]"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
            >
              <Clock size={11} className="shrink-0" />
              <span>Last met:</span>
              {dossier.pastMeetings.slice(0, 2).map((pm, idx) => (
                <span key={pm.id} className="inline-flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
                  {idx > 0 && <span style={{ color: 'var(--text-muted)' }}>·</span>}
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: pm.accountColor }} />
                  <span className="font-medium tabular-nums">{formatShortDate(pm.startAt)}</span>
                  <span className="max-w-[180px] truncate">({pm.title})</span>
                </span>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
