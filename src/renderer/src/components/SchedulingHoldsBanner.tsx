import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarCheck2, CalendarClock, Check, Loader2, Sparkles, X } from 'lucide-react'
import {
  formatSlotDateLabel,
  formatSlotRangeLabel,
  getLocalTimeZone,
  shortTimeZoneName
} from '../../../../packages/shared/src/availability'
import {
  buildConfirmedHoldTitle,
  collectHoldConfirmAttendees,
  detectMentionedHoldSlots,
  type HoldReplyMatch,
  type SchedulingHoldBatch
} from '../../../../packages/shared/src/scheduling-holds'
import { regionLocale } from '../../../shared/region'
import type { Account, ThreadDetail } from '../../../shared/types'
import { subscribeDataUpdateTopics } from '../store/useAppStore'

interface SchedulingHoldsBannerProps {
  thread: ThreadDetail
  accounts: Account[]
  showToast: (msg: string, undo?: () => Promise<void>, durationMs?: number) => void
  onChanged?: () => void
}

export const SchedulingHoldsBanner: React.FC<SchedulingHoldsBannerProps> = ({
  thread,
  accounts,
  showToast,
  onChanged
}) => {
  const [batches, setBatches] = useState<SchedulingHoldBatch[]>([])
  const [busyKeyByThread, setBusyKeyByThread] = useState<Record<string, string>>({})
  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const queuedLoadRef = useRef(false)
  const busyThreadsRef = useRef(new Set<string>())
  const busyKey = busyKeyByThread[thread.id] ?? null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadHolds = useCallback(async () => {
    if (typeof window.glassmail?.listSchedulingHolds !== 'function') {
      if (mountedRef.current) setBatches([])
      return
    }
    const seq = ++reqSeqRef.current
    try {
      const rows = await window.glassmail.listSchedulingHolds(thread.id)
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBatches(Array.isArray(rows) ? rows : [])
      }
    } catch {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBatches([])
      }
    }
  }, [thread.id])

  const loadHoldsRef = useRef(loadHolds)
  loadHoldsRef.current = loadHolds
  const prevThreadIdRef = useRef(thread.id)

  const scheduleLoadHolds = useCallback(() => {
    if (queuedLoadRef.current) return
    queuedLoadRef.current = true
    queueMicrotask(() => {
      queuedLoadRef.current = false
      if (!mountedRef.current) return
      void loadHoldsRef.current()
    })
  }, [])

  useEffect(() => {
    if (prevThreadIdRef.current !== thread.id) {
      prevThreadIdRef.current = thread.id
      reqSeqRef.current += 1
      setBatches([])
    }
    scheduleLoadHolds()
  }, [thread.id, thread.messageCount, thread.lastMessageAt, scheduleLoadHolds])

  useEffect(() => {
    return subscribeDataUpdateTopics((topics) => {
      if (topics === 'all' || topics.has('calendar') || topics.has('threads') || topics.has('mail')) {
        scheduleLoadHolds()
      }
    })
  }, [scheduleLoadHolds])

  const ownAccountEmails = useMemo(
    () => accounts.map((a) => a.email).filter(Boolean),
    [accounts]
  )
  const locale = regionLocale()
  const localTz = useMemo(() => getLocalTimeZone(), [])

  const messageInputs = useMemo(
    () =>
      (thread.messages || []).map((m) => ({
        id: m.id,
        fromEmail: m.from?.email,
        date: m.date,
        isDraft: m.isDraft,
        bodyText: m.bodyText,
        snippet: m.snippet
      })),
    [thread.messages]
  )

  const threadParticipantEmails = useMemo(() => {
    const emails = new Set<string>()
    for (const p of thread.participants || []) {
      if (p.email) emails.add(p.email)
    }
    for (const m of thread.messages || []) {
      if (m.from?.email) emails.add(m.from.email)
      for (const p of m.to || []) if (p.email) emails.add(p.email)
      for (const p of m.cc || []) if (p.email) emails.add(p.email)
    }
    return Array.from(emails)
  }, [thread.participants, thread.messages])

  const batchMatches = useMemo(() => {
    const map = new Map<string, HoldReplyMatch | null>()
    for (const batch of batches) {
      const isCleanupOnly = Boolean(
        batch.confirmedEventId || batch.slots.some((s) => s.status === 'confirmed')
      )
      map.set(
        batch.id,
        isCleanupOnly ? null : detectMentionedHoldSlots(batch, messageInputs, ownAccountEmails, localTz)
      )
    }
    return map
  }, [batches, messageInputs, ownAccountEmails, localTz])

  if (batches.length === 0) return null

  const handleConfirm = async (batch: SchedulingHoldBatch, eventId: string) => {
    const targetThreadId = thread.id
    const key = `confirm:${batch.id}:${eventId}`
    if (busyThreadsRef.current.has(targetThreadId)) return
    busyThreadsRef.current.add(targetThreadId)
    setBusyKeyByThread((prev) => ({ ...prev, [targetThreadId]: key }))
    try {
      const attendees = collectHoldConfirmAttendees(batch, threadParticipantEmails, ownAccountEmails)
      const title = buildConfirmedHoldTitle(batch, thread.subject)
      const account = accounts.find((a) => a.id === batch.accountId)
      const isLocalOnly = Boolean(
        account &&
          (account.isDemo ||
            account.provider === 'outlook-local' ||
            (account.provider === 'imap' && !account.caldavUrl))
      )
      const res = await window.glassmail.confirmSchedulingHold({
        batchId: batch.id,
        eventId,
        title,
        attendees,
        sendUpdates: isLocalOnly ? 'none' : 'all'
      })
      if (!res.ok) {
        showToast(res.error || 'Could not confirm this calendar hold', undefined, 4000)
        return
      }
      const slot = batch.slots.find((s) => s.eventId === eventId)
      const when = slot
        ? `${formatSlotDateLabel(slot.startAt, batch.timeZone || localTz, locale)} · ${formatSlotRangeLabel(slot, batch.timeZone || localTz, locale)}`
        : title
      const released = res.releasedCount ?? 0
      const failedRelease = res.failedReleaseCount ?? 0
      const suffix =
        released > 0 && failedRelease > 0
          ? ` · released ${released}, ${failedRelease} could not be removed`
          : released > 0
            ? ` & released ${released} unused ${released === 1 ? 'hold' : 'holds'}`
            : failedRelease > 0
              ? ` · ${failedRelease} unused ${failedRelease === 1 ? 'hold' : 'holds'} could not be removed`
              : ''
      showToast(`Booked ${when}${suffix}`, undefined, 4500)
      if (mountedRef.current) {
        await loadHoldsRef.current()
        if (mountedRef.current) onChanged?.()
      }
    } catch {
      showToast('Could not confirm this calendar hold', undefined, 4000)
    } finally {
      busyThreadsRef.current.delete(targetThreadId)
      if (mountedRef.current) {
        setBusyKeyByThread((prev) => {
          if (!(targetThreadId in prev)) return prev
          const next = { ...prev }
          delete next[targetThreadId]
          return next
        })
      }
    }
  }

  const handleReleaseAll = async (batch: SchedulingHoldBatch) => {
    const targetThreadId = thread.id
    const key = `release:${batch.id}`
    if (busyThreadsRef.current.has(targetThreadId)) return
    busyThreadsRef.current.add(targetThreadId)
    setBusyKeyByThread((prev) => ({ ...prev, [targetThreadId]: key }))
    try {
      const res = await window.glassmail.releaseSchedulingHolds(batch.id)
      if (res.ok) {
        showToast(
          `Released ${res.releasedCount} tentative ${res.releasedCount === 1 ? 'hold' : 'holds'}`,
          undefined,
          3000
        )
      } else {
        showToast(res.error || 'Some holds could not be released', undefined, 4000)
      }
      if (mountedRef.current) {
        await loadHoldsRef.current()
        if (mountedRef.current) onChanged?.()
      }
    } catch {
      showToast('Could not release holds', undefined, 4000)
    } finally {
      busyThreadsRef.current.delete(targetThreadId)
      if (mountedRef.current) {
        setBusyKeyByThread((prev) => {
          if (!(targetThreadId in prev)) return prev
          const next = { ...prev }
          delete next[targetThreadId]
          return next
        })
      }
    }
  }

  return (
    <div className="mt-4 space-y-2.5" data-testid="scheduling-holds-banner" aria-busy={Boolean(busyKey)}>
      {batches.map((batch) => {
        const activeSlots = batch.slots.filter((s) => s.status === 'held')
        if (activeSlots.length === 0) return null
        const isCleanupOnly = Boolean(
          batch.confirmedEventId || batch.slots.some((s) => s.status === 'confirmed')
        )
        const replyMatch = isCleanupOnly ? null : (batchMatches.get(batch.id) ?? null)
        const tz = batch.timeZone || localTz
        const tzLabel = shortTimeZoneName(activeSlots[0].startAt, tz, locale)
        const secondaryTzLabel =
          batch.secondaryTimeZone && batch.secondaryTimeZone !== tz
            ? shortTimeZoneName(activeSlots[0].startAt, batch.secondaryTimeZone, locale)
            : null
        const account = accounts.find((a) => a.id === batch.accountId)
        const isLocalOnly = Boolean(
          account &&
            (account.isDemo ||
              account.provider === 'outlook-local' ||
              (account.provider === 'imap' && !account.caldavUrl))
        )
        const orderedSlots = replyMatch
          ? [...activeSlots].sort((a, b) =>
              a.eventId === replyMatch.eventId ? -1 : b.eventId === replyMatch.eventId ? 1 : a.startAt - b.startAt
            )
          : [...activeSlots].sort((a, b) => a.startAt - b.startAt)
        const releaseBusy = busyKey === `release:${batch.id}`

        return (
          <div
            key={batch.id}
            className="rounded-xl border p-3.5"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                >
                  <CalendarClock size={15} />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {isCleanupOnly
                        ? `${activeSlots.length} leftover tentative ${activeSlots.length === 1 ? 'hold' : 'holds'} to release`
                        : `${activeSlots.length} tentative ${activeSlots.length === 1 ? 'hold' : 'holds'} on your calendar`}
                    </span>
                    <span
                      className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
                    >
                      {secondaryTzLabel ? `${tzLabel} · ${secondaryTzLabel}` : tzLabel}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {isCleanupOnly
                      ? 'Meeting booked — these unused holds could not be removed automatically. Retry release to clear them.'
                      : replyMatch
                        ? 'Reply mentioned a proposed time — confirm in one click to book and clear the rest.'
                        : isLocalOnly
                          ? 'Pick the confirmed slot to book on your local calendar and release unused holds.'
                          : 'Pick the confirmed slot to send the calendar invite and release unused holds.'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={Boolean(busyKey)}
                onClick={() => void handleReleaseAll(batch)}
                className="inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                title={
                  isCleanupOnly
                    ? 'Retry deleting the leftover tentative holds from this batch'
                    : 'Delete all tentative holds from this batch'
                }
              >
                {releaseBusy ? <Loader2 size={11} className="animate-spin" /> : <X size={11} />}
                {isCleanupOnly ? 'Retry release' : 'Release all'}
              </button>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {orderedSlots.map((slot) => {
                const isSuggested = replyMatch?.eventId === slot.eventId
                const confirmBusy = busyKey === `confirm:${batch.id}:${slot.eventId}`
                const otherCount = activeSlots.length - 1
                const dateLabel = formatSlotDateLabel(slot.startAt, tz, locale)
                const rangeLabel = formatSlotRangeLabel(slot, tz, locale)
                return (
                  <div
                    key={slot.eventId}
                    className="flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5"
                    style={{
                      background: isSuggested ? 'var(--accent-soft)' : 'var(--bg-main)',
                      borderColor: isSuggested ? 'var(--accent)' : 'var(--border-subtle)'
                    }}
                  >
                    <div className="flex items-center gap-1.5">
                      {isSuggested && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{ background: 'var(--bg-elevated)', color: 'var(--accent-text)' }}
                          title={replyMatch?.excerpt ? `Matched: "${replyMatch.excerpt}"` : 'Mentioned in reply'}
                        >
                          <Sparkles size={9} />
                          Mentioned
                        </span>
                      )}
                      <span
                        className="text-[12px] font-medium tabular-nums"
                        style={{ color: isSuggested ? 'var(--accent-text)' : 'var(--text-primary)' }}
                      >
                        {dateLabel} · {rangeLabel}
                      </span>
                    </div>
                    {!isCleanupOnly && (
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleConfirm(batch, slot.eventId)}
                        className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition hover:brightness-105 disabled:opacity-45"
                        style={
                          isSuggested
                            ? { background: 'var(--accent-btn)', color: '#fff' }
                            : {
                                background: 'var(--bg-elevated)',
                                color: 'var(--text-primary)',
                                border: '1px solid var(--border-strong)'
                              }
                        }
                      >
                        {confirmBusy ? (
                          <Loader2 size={10} className="animate-spin" />
                        ) : isSuggested ? (
                          <CalendarCheck2 size={11} />
                        ) : (
                          <Check size={10} />
                        )}
                        {isSuggested && otherCount > 0
                          ? `Book & release ${otherCount}`
                          : 'Book'}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
