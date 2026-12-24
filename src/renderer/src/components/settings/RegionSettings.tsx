import React from 'react'
import {
  cleanWorkingHours,
  firstDayForLocale,
  firstDayOfWeek,
  formatMinuteOfDay,
  regionLocale,
  weekdayName
} from '../../../../shared/region'
import { osName } from '../../utils/platform'
import type { AppSettings, DateFormatSetting, FirstDaySetting, WorkingHours } from '../../../../shared/types'
import type { UpdateAndSaveFn } from './types'

const SELECT_CLASS = 'rounded-lg border px-3 py-1.5 text-[13px] outline-none'
const SELECT_STYLE = { background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }
const HALF_HOURS = Array.from({ length: 49 }, (_, i) => i * 30)

/** Half-hour choices plus the saved time when it sits between two of them. */
function timeChoices(saved: number, allowed: (minute: number) => boolean): number[] {
  return [...new Set([...HALF_HOURS, saved])].filter(allowed).sort((a, b) => a - b)
}

export const RegionSettings: React.FC<{ draft: AppSettings; updateAndSave: UpdateAndSaveFn }> = ({
  draft,
  updateAndSave
}) => {
  const locale = regionLocale()
  const systemLocale = window.glassmail.systemLocale || undefined
  const today = new Date()
  const example = today.toLocaleDateString(systemLocale, { day: 'numeric', month: 'short', year: 'numeric' })
  const hours = cleanWorkingHours(draft.workingHours)
  const weekStart = firstDayOfWeek()
  const saveHours = (next: Partial<WorkingHours>): void =>
    void updateAndSave({ ...draft, workingHours: { ...hours, ...next } })
  const timeText = (minute: number): string => (minute === 24 * 60 ? 'Midnight' : formatMinuteOfDay(minute, locale))

  return (
    <>
      <div>
        <label htmlFor="region-date-format" className="mb-1 block text-[13px] font-semibold">
          Date &amp; Time Format
        </label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          {osName === 'Windows'
            ? 'The Windows region is set in Windows Settings › Time & language.'
            : `The ${osName} region is set in your system settings.`}{' '}
          EveryBox reads it when it starts.
        </p>
        <select
          id="region-date-format"
          value={draft.dateFormat || 'system'}
          onChange={(e) => void updateAndSave({ ...draft, dateFormat: e.target.value as DateFormatSetting })}
          className={`w-80 max-w-full ${SELECT_CLASS}`}
          style={SELECT_STYLE}
        >
          <option value="system">{osName} region ({example})</option>
          <option value="us">US English calendar and assistant</option>
        </select>
      </div>

      <div>
        <label htmlFor="region-first-day" className="mb-1 block text-[13px] font-semibold">
          First Day of the Week
        </label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Used by the calendar, the message list&apos;s date headers and &quot;this week&quot; in the assistant.
        </p>
        <select
          id="region-first-day"
          value={draft.firstDayOfWeek || 'system'}
          onChange={(e) => void updateAndSave({ ...draft, firstDayOfWeek: e.target.value as FirstDaySetting })}
          className={`w-80 max-w-full ${SELECT_CLASS}`}
          style={SELECT_STYLE}
        >
          <option value="system">{osName} region ({weekdayName(firstDayForLocale(systemLocale), locale, 'long')})</option>
          <option value="sunday">{weekdayName(0, locale, 'long')}</option>
          <option value="monday">{weekdayName(1, locale, 'long')}</option>
          <option value="saturday">{weekdayName(6, locale, 'long')}</option>
        </select>
      </div>

      <div role="group" aria-labelledby="region-working-hours">
        <div id="region-working-hours" className="mb-1 text-[13px] font-semibold">
          Working Days &amp; Hours
        </div>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          The assistant offers free time inside these hours. Asking about only one or two days includes your days off.
        </p>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7).map((day) => {
            const active = hours.days.includes(day)
            const onlyOne = active && hours.days.length === 1
            return (
              <button
                key={day}
                type="button"
                aria-pressed={active}
                aria-label={weekdayName(day, locale, 'long')}
                disabled={onlyOne}
                title={onlyOne ? 'At least one working day is needed' : undefined}
                onClick={() =>
                  saveHours({ days: active ? hours.days.filter((d) => d !== day) : [...hours.days, day].sort() })
                }
                className="min-w-12 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition disabled:cursor-not-allowed"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                  color: active ? 'var(--accent-text)' : 'var(--text-secondary)'
                }}
              >
                {weekdayName(day, locale)}
              </button>
            )
          })}
        </div>
        <div className="flex items-center gap-2 text-[13px]">
          <select
            aria-label="Working hours start"
            value={hours.startMinute}
            onChange={(e) => saveHours({ startMinute: Number(e.target.value) })}
            className={SELECT_CLASS}
            style={SELECT_STYLE}
          >
            {timeChoices(hours.startMinute, (m) => m < hours.endMinute).map((m) => (
              <option key={m} value={m}>
                {timeText(m)}
              </option>
            ))}
          </select>
          <span style={{ color: 'var(--text-muted)' }}>to</span>
          <select
            aria-label="Working hours end"
            value={hours.endMinute}
            onChange={(e) => saveHours({ endMinute: Number(e.target.value) })}
            className={SELECT_CLASS}
            style={SELECT_STYLE}
          >
            {timeChoices(hours.endMinute, (m) => m > hours.startMinute).map((m) => (
              <option key={m} value={m}>
                {timeText(m)}
              </option>
            ))}
          </select>
        </div>
      </div>
    </>
  )
}
