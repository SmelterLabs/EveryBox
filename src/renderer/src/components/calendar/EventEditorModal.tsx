import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, X } from 'lucide-react'
import type { Account } from '../../../../shared/types'
import {
  computeEventBounds,
  formatLocalDateInput,
  isValidAttendeeEmail,
  type MergedCalendarEvent
} from './eventUtils'

export interface EventEditorInitialValues {
  title: string
  accountId: string
  allDay: boolean
  dateStr: string
  endDateStr: string
  startTime: string
  endTime: string
  attendees: string[]
  location: string
  description: string
}

export interface EventEditorSubmitData {
  accountId: string
  title: string
  description?: string
  location?: string
  startAt: number
  endAt: number
  allDay: boolean
  attendees: string[]
}

interface EventEditorModalProps {
  mode: 'create' | 'edit'
  accounts: Account[]
  initialValues: EventEditorInitialValues
  editingItem?: MergedCalendarEvent | null
  confirmDialogOpen: boolean
  onRequestDiscard: (onConfirmDiscard: () => void) => void
  onSubmit: (data: EventEditorSubmitData) => Promise<{ ok: boolean; error?: string }>
  onDelete?: (item: MergedCalendarEvent) => void
  onClose: () => void
}

function normalizeEmailList(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of list) {
    const email = raw.trim()
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(email)
  }
  return out
}

export const EventEditorModal: React.FC<EventEditorModalProps> = ({
  mode,
  accounts,
  initialValues,
  editingItem,
  confirmDialogOpen,
  onRequestDiscard,
  onSubmit,
  onDelete,
  onClose
}) => {
  const initialAttendees = useMemo(
    () => normalizeEmailList(initialValues.attendees),
    [initialValues.attendees]
  )

  const [title, setTitle] = useState(initialValues.title)
  const [accountId, setAccountId] = useState(initialValues.accountId)
  const [allDay, setAllDay] = useState(initialValues.allDay)
  const [dateStr, setDateStr] = useState(initialValues.dateStr)
  const [endDateStr, setEndDateStr] = useState(initialValues.endDateStr || initialValues.dateStr)
  const [startTime, setStartTime] = useState(initialValues.startTime)
  const [endTime, setEndTime] = useState(initialValues.endTime)
  const [attendees, setAttendees] = useState<string[]>(initialAttendees)
  const [attendeeDraft, setAttendeeDraft] = useState('')
  const [attendeeError, setAttendeeError] = useState<string | null>(null)
  const [location, setLocation] = useState(initialValues.location)
  const [description, setDescription] = useState(initialValues.description)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const attendeeInputRef = useRef<HTMLInputElement | null>(null)

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === accountId) || accounts[0] || null,
    [accounts, accountId]
  )

  const accentColor =
    mode === 'edit' && editingItem
      ? editingItem.primary.accountColor
      : selectedAccount?.color || 'var(--accent)'

  const otherAccountLabels = useMemo(() => {
    if (mode !== 'edit' || !editingItem || editingItem.occurrences.length <= 1) return ''
    const primaryId = editingItem.primary.accountId
    const names: string[] = []
    const seen = new Set<string>()
    for (const occ of editingItem.occurrences) {
      if (occ.accountId === primaryId) continue
      const acc = accounts.find((a) => a.id === occ.accountId)
      const label = acc?.name || occ.calendarName || occ.email
      if (!seen.has(label)) {
        seen.add(label)
        names.push(label)
      }
    }
    return names.join(', ')
  }, [mode, editingItem, accounts])

  const bounds = useMemo(
    () =>
      computeEventBounds({
        allDay,
        dateStr,
        endDateStr,
        startTime,
        endTime
      }),
    [allDay, dateStr, endDateStr, startTime, endTime]
  )
  const scheduleError = 'error' in bounds ? bounds.error : null

  const isDirty = useMemo(() => {
    if (title !== initialValues.title) return true
    if (accountId !== initialValues.accountId) return true
    if (allDay !== initialValues.allDay) return true
    if (dateStr !== initialValues.dateStr) return true
    if (allDay && endDateStr !== (initialValues.endDateStr || initialValues.dateStr)) return true
    if (!allDay && (startTime !== initialValues.startTime || endTime !== initialValues.endTime)) return true
    if (location !== initialValues.location) return true
    if (description !== initialValues.description) return true
    if (attendeeDraft.trim().length > 0) return true
    if (attendees.length !== initialAttendees.length) return true
    for (let i = 0; i < attendees.length; i += 1) {
      if (attendees[i].toLowerCase() !== initialAttendees[i].toLowerCase()) return true
    }
    return false
  }, [
    title,
    accountId,
    allDay,
    dateStr,
    endDateStr,
    startTime,
    endTime,
    location,
    description,
    attendeeDraft,
    attendees,
    initialValues,
    initialAttendees
  ])

  const attemptClose = useCallback(() => {
    if (saving) return
    if (!isDirty) {
      onClose()
      return
    }
    onRequestDiscard(onClose)
  }, [saving, isDirty, onClose, onRequestDiscard])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (confirmDialogOpen) return
      e.preventDefault()
      e.stopPropagation()
      attemptClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [attemptClose, confirmDialogOpen])

  const commitAttendeeDraft = useCallback(
    (rawValue: string): { ok: boolean; nextAttendees: string[] } => {
      const parts = rawValue
        .split(/[,\s;]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (parts.length === 0) {
        setAttendeeDraft('')
        setAttendeeError(null)
        return { ok: true, nextAttendees: attendees }
      }
      const invalid = parts.find((p) => !isValidAttendeeEmail(p))
      if (invalid) {
        setAttendeeError(`"${invalid}" is not a valid email address.`)
        return { ok: false, nextAttendees: attendees }
      }
      const next = normalizeEmailList([...attendees, ...parts])
      setAttendees(next)
      setAttendeeDraft('')
      setAttendeeError(null)
      return { ok: true, nextAttendees: next }
    },
    [attendees]
  )

  const handleRemoveAttendee = (email: string) => {
    setAttendees((prev) => prev.filter((item) => item.toLowerCase() !== email.toLowerCase()))
  }

  const handleToggleAllDay = () => {
    setAllDay((prev) => {
      const next = !prev
      if (next && (!endDateStr || endDateStr < dateStr)) {
        setEndDateStr(dateStr || formatLocalDateInput(new Date()))
      }
      return next
    })
  }

  const handleDateChange = (nextStart: string) => {
    setDateStr(nextStart)
    if (allDay && (!endDateStr || endDateStr < nextStart)) {
      setEndDateStr(nextStart)
    }
  }

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    setSubmitError(null)

    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      setSubmitError('Please enter an event title.')
      return
    }
    if (!accountId) {
      setSubmitError('Please select an account.')
      return
    }
    if ('error' in bounds) {
      return
    }

    let finalAttendees = attendees
    if (attendeeDraft.trim()) {
      const committed = commitAttendeeDraft(attendeeDraft)
      if (!committed.ok) return
      finalAttendees = committed.nextAttendees
    }

    setSaving(true)
    try {
      const res = await onSubmit({
        accountId,
        title: trimmedTitle,
        description: description.trim() || undefined,
        location: location.trim() || undefined,
        startAt: bounds.startAt,
        endAt: bounds.endAt,
        allDay,
        attendees: finalAttendees
      })
      if (!res.ok) {
        setSubmitError(res.error || 'Could not save event.')
      }
    } finally {
      setSaving(false)
    }
  }

  const modalTitle = mode === 'edit' ? 'Edit Calendar Event' : 'New Calendar Event'
  const canDelete = mode === 'edit' && editingItem && !editingItem.primary.readOnly && Boolean(onDelete)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onClick={attemptClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="event-editor-modal-title"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[560px] overflow-hidden rounded-2xl border shadow-2xl"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
      >
        {/* Thin account accent hairline */}
        <div className="h-[2px] w-full" style={{ background: accentColor }} />

        {/* Modal Header */}
        <div
          className="flex items-center justify-between border-b px-6 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <h2
            id="event-editor-modal-title"
            className="text-[16px] font-semibold tracking-[-0.01em]"
            style={{ color: 'var(--text-primary)' }}
          >
            {modalTitle}
          </h2>
          <button
            type="button"
            onClick={attemptClose}
            aria-label="Close modal"
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {/* Modal Form Body */}
        <form onSubmit={(e) => void handleFormSubmit(e)}>
          <div className="max-h-[72vh] space-y-4 overflow-y-auto px-6 py-5">
            {/* Title */}
            <div className="space-y-1.5">
              <label
                htmlFor="event-editor-title"
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Title
              </label>
              <input
                id="event-editor-title"
                required
                autoFocus
                type="text"
                placeholder="Event title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-lg border px-3 py-2 text-[13.5px] outline-none transition focus:border-[var(--accent)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-primary)'
                }}
              />
            </div>

            {/* Account Row */}
            <div className="space-y-1.5">
              <label
                htmlFor={mode === 'create' ? 'event-editor-account' : undefined}
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Account
              </label>
              {mode === 'create' ? (
                <select
                  id="event-editor-account"
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition focus:border-[var(--accent)]"
                  style={{
                    background: 'var(--bg-main)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--text-primary)'
                  }}
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.email})
                    </option>
                  ))}
                </select>
              ) : (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
                  style={{
                    background: 'var(--bg-main)',
                    borderColor: 'var(--border-strong)'
                  }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ background: accentColor }}
                    />
                    <span className="truncate text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                      {selectedAccount
                        ? `${selectedAccount.name} (${selectedAccount.email})`
                        : editingItem?.primary.accountEmail || 'Calendar account'}
                    </span>
                  </div>
                  {otherAccountLabels && (
                    <span className="shrink-0 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      Also on {otherAccountLabels}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Schedule Row */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
                  Schedule
                </span>
                <div className="inline-flex items-center gap-2 select-none">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    All day
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={allDay}
                    aria-label="All day"
                    onClick={handleToggleAllDay}
                    className="relative inline-flex h-[18px] w-[34px] items-center rounded-full border transition-colors"
                    style={{
                      background: allDay ? 'var(--accent-btn)' : 'var(--bg-main)',
                      borderColor: allDay ? 'var(--accent-btn)' : 'var(--border-strong)'
                    }}
                  >
                    <span
                      className="inline-block h-3 w-3 rounded-full transition-transform"
                      style={{
                        background: allDay ? '#ffffff' : 'var(--text-muted)',
                        transform: allDay ? 'translateX(17px)' : 'translateX(2px)'
                      }}
                    />
                  </button>
                </div>
              </div>

              {allDay ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="event-editor-start-date"
                      className="mb-1 block text-[11px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Start date
                    </label>
                    <input
                      id="event-editor-start-date"
                      type="date"
                      value={dateStr}
                      onChange={(e) => handleDateChange(e.target.value)}
                      className="w-full rounded-lg border px-3 py-2 text-[13px] tabular-nums outline-none transition focus:border-[var(--accent)]"
                      style={{
                        background: 'var(--bg-main)',
                        borderColor: scheduleError ? 'var(--danger)' : 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="event-editor-end-date"
                      className="mb-1 block text-[11px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      End date
                    </label>
                    <input
                      id="event-editor-end-date"
                      type="date"
                      value={endDateStr}
                      min={dateStr}
                      onChange={(e) => setEndDateStr(e.target.value)}
                      className="w-full rounded-lg border px-3 py-2 text-[13px] tabular-nums outline-none transition focus:border-[var(--accent)]"
                      style={{
                        background: 'var(--bg-main)',
                        borderColor: scheduleError ? 'var(--danger)' : 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="event-editor-date" className="sr-only">
                      Date
                    </label>
                    <input
                      id="event-editor-date"
                      type="date"
                      value={dateStr}
                      onChange={(e) => handleDateChange(e.target.value)}
                      className="w-full rounded-lg border px-3 py-2 text-[13px] tabular-nums outline-none transition focus:border-[var(--accent)]"
                      style={{
                        background: 'var(--bg-main)',
                        borderColor: scheduleError ? 'var(--danger)' : 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                  <div>
                    <label htmlFor="event-editor-start-time" className="sr-only">
                      Start time
                    </label>
                    <input
                      id="event-editor-start-time"
                      type="time"
                      value={startTime}
                      onChange={(e) => setStartTime(e.target.value)}
                      className="w-full rounded-lg border px-3 py-2 text-[13px] tabular-nums outline-none transition focus:border-[var(--accent)]"
                      style={{
                        background: 'var(--bg-main)',
                        borderColor: scheduleError ? 'var(--danger)' : 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                  <div>
                    <label htmlFor="event-editor-end-time" className="sr-only">
                      End time
                    </label>
                    <input
                      id="event-editor-end-time"
                      type="time"
                      value={endTime}
                      onChange={(e) => setEndTime(e.target.value)}
                      className="w-full rounded-lg border px-3 py-2 text-[13px] tabular-nums outline-none transition focus:border-[var(--accent)]"
                      style={{
                        background: 'var(--bg-main)',
                        borderColor: scheduleError ? 'var(--danger)' : 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                </div>
              )}

              {scheduleError && (
                <p
                  role="alert"
                  className="flex items-center gap-1.5 text-[12px] font-medium"
                  style={{ color: 'var(--danger)' }}
                >
                  <AlertCircle size={13} className="shrink-0" />
                  <span>{scheduleError}</span>
                </p>
              )}
            </div>

            {/* Attendees Section */}
            <div className="space-y-1.5">
              <label
                htmlFor="event-editor-attendee"
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Attendees
              </label>
              <div
                onClick={() => attendeeInputRef.current?.focus()}
                className="flex flex-wrap items-center gap-1.5 rounded-lg border p-2 transition focus-within:border-[var(--accent)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: attendeeError ? 'var(--danger)' : 'var(--border-strong)'
                }}
              >
                {attendees.map((email) => (
                  <span
                    key={email}
                    className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[12px] font-medium"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    <span>{email}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${email}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        handleRemoveAttendee(email)
                      }}
                      className="rounded p-0.5 transition hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
                <input
                  ref={attendeeInputRef}
                  id="event-editor-attendee"
                  type="text"
                  inputMode="email"
                  placeholder="Add attendee email..."
                  value={attendeeDraft}
                  onChange={(e) => {
                    setAttendeeDraft(e.target.value)
                    if (attendeeError) setAttendeeError(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',' || e.key === 'Tab') {
                      if (attendeeDraft.trim()) {
                        e.preventDefault()
                        commitAttendeeDraft(attendeeDraft)
                      }
                    } else if (e.key === 'Backspace' && !attendeeDraft && attendees.length > 0) {
                      setAttendees((prev) => prev.slice(0, -1))
                    }
                  }}
                  onBlur={() => {
                    if (attendeeDraft.trim()) {
                      commitAttendeeDraft(attendeeDraft)
                    }
                  }}
                  className="min-w-[160px] flex-1 bg-transparent px-1 py-0.5 text-[12.5px] outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
              {attendeeError && (
                <p
                  role="alert"
                  className="flex items-center gap-1.5 text-[12px] font-medium"
                  style={{ color: 'var(--danger)' }}
                >
                  <AlertCircle size={13} className="shrink-0" />
                  <span>{attendeeError}</span>
                </p>
              )}
            </div>

            {/* Location or Meeting Link */}
            <div className="space-y-1.5">
              <label
                htmlFor="event-editor-location"
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Location or meeting link
              </label>
              <input
                id="event-editor-location"
                type="text"
                placeholder="Optional"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition focus:border-[var(--accent)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-primary)'
                }}
              />
            </div>

            {/* Notes */}
            <div className="space-y-1.5">
              <label
                htmlFor="event-editor-notes"
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Notes
              </label>
              <textarea
                id="event-editor-notes"
                rows={3}
                placeholder="Agenda or notes (optional)"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full resize-none rounded-lg border px-3 py-2 text-[13px] outline-none transition focus:border-[var(--accent)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-primary)'
                }}
              />
            </div>

            {submitError && (
              <p
                role="alert"
                className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[12.5px] font-medium"
                style={{
                  borderColor: 'color-mix(in srgb, var(--danger) 40%, transparent)',
                  background: 'color-mix(in srgb, var(--danger) 10%, transparent)',
                  color: 'var(--danger)'
                }}
              >
                <AlertCircle size={14} className="shrink-0" />
                <span>{submitError}</span>
              </p>
            )}
          </div>

          {/* Modal Footer */}
          <div
            className="flex items-center justify-between gap-3 border-t px-6 py-4"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-main)' }}
          >
            <div>
              {canDelete && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onDelete!(editingItem!)}
                  className="rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ color: 'var(--danger)' }}
                >
                  Delete event
                </button>
              )}
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={saving}
                onClick={attemptClose}
                className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || Boolean(scheduleError)}
                className="rounded-lg px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:brightness-110 disabled:opacity-50"
                style={{ background: 'var(--accent-btn)' }}
              >
                {saving
                  ? 'Saving…'
                  : mode === 'edit'
                    ? 'Save changes'
                    : 'Save event'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}
