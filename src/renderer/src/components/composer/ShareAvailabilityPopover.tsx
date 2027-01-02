import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarClock, Check, Copy, Globe, Loader2, RefreshCw, Sparkles, X } from 'lucide-react'
import {
  buildHoldTitle,
  COMMON_TIMEZONES,
  computeAvailabilityDays,
  formatAvailabilityBlock,
  formatSlotTimeOnly,
  getLocalTimeZone,
  pickRecommendedSlots,
  shortTimeZoneName,
  type AvailabilitySlot
} from '../../../../../packages/shared/src/availability'
import { regionLocale } from '../../../../shared/region'
import type { Account, CalendarEvent, WorkingHours } from '../../../../shared/types'

const DURATION_OPTIONS = [15, 30, 45, 60] as const
const HORIZON_OPTIONS = [5, 10] as const

interface ShareAvailabilityPopoverProps {
  inPane: boolean
  accounts: Account[]
  activeAccount?: Account
  activeAccountIds: string[]
  workingHours?: WorkingHours
  subject: string
  recipients: string[]
  onInsert: (
    html: string,
    plainText: string,
    slots: AvailabilitySlot[],
    createHolds: boolean,
    secondaryTimeZone?: string
  ) => Promise<void> | void
  onCopyText: (plainText: string, holdWasEnabled: boolean) => void
  onClose: () => void
}

export const ShareAvailabilityPopover: React.FC<ShareAvailabilityPopoverProps> = ({
  inPane,
  accounts,
  activeAccount,
  activeAccountIds,
  workingHours,
  subject,
  recipients,
  onInsert,
  onCopyText,
  onClose
}) => {
  const enabledAccounts = useMemo(
    () => accounts.filter((a) => a.isEnabled && a.calendarEnabled !== false),
    [accounts]
  )
  const hasMultipleAccounts = enabledAccounts.length > 1
  const [scope, setScope] = useState<'all' | 'focus'>('all')
  const [durationMinutes, setDurationMinutes] = useState<number>(30)
  const [horizonDays, setHorizonDays] = useState<number>(5)
  const [bufferMinutes, setBufferMinutes] = useState<number>(0)
  const [includeDaysOff, setIncludeDaysOff] = useState<boolean>(false)
  const [secondaryTz, setSecondaryTz] = useState<string>('')
  const [holdOnCalendar, setHoldOnCalendar] = useState<boolean>(false)
  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [inserting, setInserting] = useState<boolean>(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [nowAnchor, setNowAnchor] = useState<number>(() => Date.now())

  const localTz = useMemo(() => getLocalTimeZone(), [])
  const locale = regionLocale()
  const localTzShort = useMemo(() => shortTimeZoneName(nowAnchor, localTz, locale), [nowAnchor, localTz, locale])

  const scopedAccountIds = useMemo(() => {
    if (scope === 'all' || !hasMultipleAccounts) {
      return enabledAccounts.map((a) => a.id)
    }
    if (activeAccountIds.length > 0 && activeAccountIds.length < enabledAccounts.length) {
      return activeAccountIds
    }
    return activeAccount ? [activeAccount.id] : enabledAccounts.map((a) => a.id)
  }, [scope, hasMultipleAccounts, enabledAccounts, activeAccountIds, activeAccount])

  const scopeLabel = useMemo(() => {
    if (activeAccountIds.length > 0 && activeAccountIds.length < enabledAccounts.length) {
      return `Focus (${activeAccountIds.length})`
    }
    return activeAccount?.name || 'This account'
  }, [activeAccountIds.length, enabledAccounts.length, activeAccount?.name])

  const loadEvents = useCallback(async () => {
    setLoading(true)
    const now = Date.now()
    setNowAnchor(now)
    const startAt = now - 24 * 3600_000
    // Query slightly past the horizon so after-hours evenings and weekends still yield full open workdays
    const endAt = now + (horizonDays + 9) * 86_400_000
    try {
      const rows = await window.glassmail.listCalendarEvents(
        startAt,
        endAt,
        scopedAccountIds.length > 0 ? scopedAccountIds : undefined
      )
      setEvents(Array.isArray(rows) ? rows : [])
    } catch {
      setEvents([])
    } finally {
      setLoading(false)
    }
  }, [horizonDays, scopedAccountIds])

  useEffect(() => {
    void loadEvents()
  }, [loadEvents])

  const ownEmails = useMemo(() => enabledAccounts.map((a) => a.email).filter(Boolean), [enabledAccounts])

  const dayGroups = useMemo(() => {
    const rangeEndAt = nowAnchor + (horizonDays + 7) * 86_400_000
    return computeAvailabilityDays(events, {
      rangeStartAt: nowAnchor,
      rangeEndAt,
      durationMinutes,
      nowMs: nowAnchor,
      workingHours,
      bufferMinutes,
      maxDays: horizonDays,
      includeDaysOff,
      ownAccountEmails: ownEmails,
      locale
    })
  }, [events, nowAnchor, horizonDays, durationMinutes, workingHours, bufferMinutes, includeDaysOff, ownEmails, locale])

  const slotIndex = useMemo(() => {
    const map = new Map<string, AvailabilitySlot>()
    for (const day of dayGroups) {
      for (const s of day.slots) map.set(s.id, s)
    }
    return map
  }, [dayGroups])

  // Drop selections that no longer exist when duration/buffer/scope changes
  useEffect(() => {
    setSelectedIds((prev) => {
      const next = prev.filter((id) => slotIndex.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [slotIndex])

  const selectedSlots = useMemo(() => {
    const list: AvailabilitySlot[] = []
    for (const id of selectedIds) {
      const found = slotIndex.get(id)
      if (found) list.push(found)
    }
    return list.sort((a, b) => a.startAt - b.startAt)
  }, [selectedIds, slotIndex])

  const formatted = useMemo(
    () =>
      formatAvailabilityBlock(selectedSlots, {
        primaryTimeZone: localTz,
        secondaryTimeZone: secondaryTz || undefined,
        locale
      }),
    [selectedSlots, localTz, secondaryTz, locale]
  )

  const toggleSlot = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleSuggest = () => {
    const recs = pickRecommendedSlots(dayGroups, 3)
    setSelectedIds(recs.map((s) => s.id))
  }

  const handleInsertClick = async () => {
    if (selectedSlots.length === 0 || inserting) return
    setInserting(true)
    try {
      await onInsert(formatted.html, formatted.text, selectedSlots, holdOnCalendar, secondaryTz || undefined)
    } finally {
      setInserting(false)
    }
  }

  const tzChoices = useMemo(
    () => COMMON_TIMEZONES.filter((t) => t.iana !== localTz),
    [localTz]
  )

  const holdTitlePreview = useMemo(() => buildHoldTitle(subject, recipients), [subject, recipients])
  const isLocalOnlyCalendar = Boolean(
    activeAccount &&
      (activeAccount.isDemo ||
        activeAccount.provider === 'outlook-local' ||
        (activeAccount.provider === 'imap' && !activeAccount.caldavUrl))
  )

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      data-testid="share-availability-popover"
      role="dialog"
      aria-label="Share availability"
      className={`absolute left-4 z-40 flex w-[min(420px,calc(100%-32px))] max-h-[min(480px,calc(100%-74px))] flex-col overflow-hidden rounded-2xl border shadow-2xl ${
        inPane ? 'top-14' : 'bottom-16'
      }`}
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
    >
      {/* Header */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <CalendarClock size={14} style={{ color: 'var(--accent)' }} />
          <span className="truncate text-[12.5px] font-semibold">Share availability</span>
          <span
            className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
            title={localTz}
          >
            {localTzShort}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleSuggest}
            disabled={loading || dayGroups.length === 0}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium transition hover:brightness-95 disabled:opacity-40"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
            title="Pick 3 well-spaced openings across upcoming days"
          >
            <Sparkles size={11} />
            Suggest 3
          </button>
          <button
            type="button"
            onClick={() => void loadEvents()}
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
            title="Refresh calendars"
            aria-label="Refresh calendars"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close availability picker"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Controls row */}
      <div
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3.5 py-2"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-main)' }}
      >
        <div
          className="inline-flex items-center rounded-lg border p-0.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-elevated)' }}
          role="group"
          aria-label="Meeting duration"
        >
          {DURATION_OPTIONS.map((mins) => {
            const active = durationMinutes === mins
            return (
              <button
                key={mins}
                type="button"
                onClick={() => setDurationMinutes(mins)}
                className="rounded-md px-2 py-0.5 text-[11px] font-medium transition"
                style={{
                  background: active ? 'var(--accent-btn)' : 'transparent',
                  color: active ? '#fff' : 'var(--text-secondary)'
                }}
              >
                {mins}m
              </button>
            )
          })}
        </div>

        <div
          className="inline-flex items-center rounded-lg border p-0.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-elevated)' }}
          role="group"
          aria-label="Days ahead"
        >
          {HORIZON_OPTIONS.map((d) => {
            const active = horizonDays === d
            return (
              <button
                key={d}
                type="button"
                onClick={() => setHorizonDays(d)}
                className="rounded-md px-2 py-0.5 text-[11px] font-medium transition"
                style={{
                  background: active ? 'var(--accent-soft)' : 'transparent',
                  color: active ? 'var(--accent-text)' : 'var(--text-secondary)'
                }}
              >
                {d}d
              </button>
            )
          })}
        </div>

        <button
          type="button"
          onClick={() => setBufferMinutes((b) => (b === 0 ? 15 : 0))}
          className="rounded-lg border px-2 py-1 text-[11px] font-medium transition"
          style={{
            borderColor: bufferMinutes > 0 ? 'var(--accent)' : 'var(--border-subtle)',
            background: bufferMinutes > 0 ? 'var(--accent-soft)' : 'var(--bg-elevated)',
            color: bufferMinutes > 0 ? 'var(--accent-text)' : 'var(--text-secondary)'
          }}
          title="Require a 15-minute break before and after existing meetings"
        >
          {bufferMinutes > 0 ? '15m buffer' : 'Buffer'}
        </button>

        {hasMultipleAccounts && (
          <button
            type="button"
            onClick={() => setScope((s) => (s === 'all' ? 'focus' : 'all'))}
            className="rounded-lg border px-2 py-1 text-[11px] font-medium transition"
            style={{
              borderColor: scope === 'all' ? 'var(--border-strong)' : 'var(--accent)',
              background: scope === 'all' ? 'var(--bg-elevated)' : 'var(--accent-soft)',
              color: scope === 'all' ? 'var(--text-secondary)' : 'var(--accent-text)'
            }}
            title="Check conflicts across all connected calendars or only the current scope"
          >
            {scope === 'all' ? `All calendars (${enabledAccounts.length})` : scopeLabel}
          </button>
        )}

        <label className="ml-auto inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          <Globe size={11} />
          <select
            value={secondaryTz}
            onChange={(e) => setSecondaryTz(e.target.value)}
            aria-label="Recipient timezone"
            className="max-w-[132px] rounded-md border px-1.5 py-0.5 text-[11px] outline-none"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)'
            }}
          >
            <option value="">Local TZ only</option>
            {tzChoices.map((tz) => (
              <option key={tz.iana} value={tz.iana}>
                + {tz.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Slot grid */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-2.5">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            <Loader2 size={14} className="animate-spin" />
            Checking {scope === 'all' ? 'all calendars' : scopeLabel}…
          </div>
        ) : dayGroups.length === 0 ? (
          <div className="space-y-2 py-5 text-center">
            <div className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
              No open {durationMinutes}-minute slots in the next {horizonDays} days
            </div>
            <div className="flex items-center justify-center gap-2">
              {!includeDaysOff && (
                <button
                  type="button"
                  onClick={() => setIncludeDaysOff(true)}
                  className="rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                >
                  Include days off
                </button>
              )}
              {horizonDays < 10 && (
                <button
                  type="button"
                  onClick={() => setHorizonDays(10)}
                  className="rounded-full px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90"
                  style={{ background: 'var(--accent-btn)' }}
                >
                  Look 10 days ahead
                </button>
              )}
            </div>
          </div>
        ) : (
          dayGroups.map((day) => (
            <div key={day.dayKey} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {day.dateLabel}
                </span>
                <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  {day.busyCount === 0
                    ? 'Open'
                    : day.busyCount === 1
                      ? '1 meeting'
                      : `${day.busyCount} meetings`}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {day.slots.map((slot) => {
                  const picked = selectedIds.includes(slot.id)
                  return (
                    <button
                      key={slot.id}
                      type="button"
                      onClick={() => toggleSlot(slot.id)}
                      aria-pressed={picked}
                      className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] font-medium tabular-nums transition"
                      style={{
                        background: picked ? 'var(--accent-btn)' : 'var(--bg-main)',
                        borderColor: picked ? 'var(--accent-btn)' : 'var(--border-subtle)',
                        color: picked ? '#fff' : 'var(--text-primary)'
                      }}
                    >
                      {picked && <Check size={11} strokeWidth={2.5} />}
                      {formatSlotTimeOnly(slot.startAt, localTz, locale)}
                    </button>
                  )
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Live preview */}
      {selectedSlots.length > 0 && (
        <div
          className="shrink-0 border-t px-3.5 py-2"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-main)' }}
        >
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              Preview
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="text-[11px] hover:underline"
              style={{ color: 'var(--text-muted)' }}
            >
              Clear
            </button>
          </div>
          <pre
            className="max-h-16 overflow-y-auto whitespace-pre-wrap font-sans text-[11.5px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formatted.text}
          </pre>
        </div>
      )}

      {/* Footer */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <label
          className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px]"
          style={{ color: 'var(--text-secondary)' }}
          title={
            isLocalOnlyCalendar
              ? `Create local EveryBox hold titled "${holdTitlePreview}" (this account's remote calendar is read-only)`
              : `Create calendar hold titled "${holdTitlePreview}" on ${activeAccount?.name || 'your calendar'} without inviting recipients`
          }
        >
          <input
            type="checkbox"
            checked={holdOnCalendar}
            onChange={(e) => setHoldOnCalendar(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
          />
          <span>{isLocalOnlyCalendar ? 'Hold locally' : 'Hold on calendar'}</span>
        </label>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={selectedSlots.length === 0}
            onClick={() => onCopyText(formatted.text, holdOnCalendar)}
            className="inline-flex h-8 items-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
            title={
              holdOnCalendar
                ? 'Copy plain text only (does not create calendar holds — click Insert & hold to place holds)'
                : 'Copy times as plain text'
            }
          >
            <Copy size={12} />
            {holdOnCalendar ? 'Copy text' : 'Copy'}
          </button>
          <button
            type="button"
            disabled={selectedSlots.length === 0 || inserting}
            onClick={() => void handleInsertClick()}
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold text-white transition hover:brightness-110 disabled:opacity-40"
            style={{ background: 'var(--accent-btn)' }}
          >
            {inserting ? <Loader2 size={12} className="animate-spin" /> : null}
            {selectedSlots.length === 0
              ? 'Select times'
              : holdOnCalendar
                ? `Insert & hold ${selectedSlots.length}`
                : `Insert ${selectedSlots.length} ${selectedSlots.length === 1 ? 'time' : 'times'}`}
          </button>
        </div>
      </div>
    </div>
  )
}
