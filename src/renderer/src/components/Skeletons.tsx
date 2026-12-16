import React from 'react'
import type { ListDensity } from '../../../shared/types'

export const SkeletonBlock: React.FC<{
  className?: string
  style?: React.CSSProperties
}> = ({ className = '', style }) => (
  <span
    aria-hidden="true"
    className={`block animate-pulse motion-reduce:animate-none ${className}`}
    style={{
      background: 'color-mix(in srgb, var(--text-muted) 16%, var(--bg-elevated))',
      ...style
    }}
  />
)

export const ThreadListSkeleton: React.FC<{
  density?: ListDensity
  count?: number
}> = ({ density = 'expanded', count = 6 }) => {
  const widths = [
    { sender: '44%', subject: '78%', snippet: '92%' },
    { sender: '56%', subject: '64%', snippet: '84%' },
    { sender: '38%', subject: '86%', snippet: '72%' },
    { sender: '62%', subject: '70%', snippet: '88%' },
    { sender: '48%', subject: '82%', snippet: '66%' },
    { sender: '52%', subject: '68%', snippet: '90%' }
  ]

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading conversations"
      data-testid="thread-list-skeleton"
      className={density === 'compact' ? 'space-y-1 px-1 py-1' : 'space-y-1.5 px-1 py-1'}
    >
      <span className="sr-only">Loading conversations…</span>
      {Array.from({ length: count }).map((_, idx) => {
        const w = widths[idx % widths.length]
        return (
          <div
            key={idx}
            className={`flex ${
              density === 'compact'
                ? 'items-center gap-2 rounded-lg py-1.5 pl-3 pr-2.5'
                : density === 'comfortable'
                  ? 'items-start gap-2.5 rounded-xl py-2 pl-3 pr-2.5'
                  : 'items-start gap-2.5 rounded-xl py-2.5 pl-3 pr-2.5'
            }`}
          >
            <div className="w-2 shrink-0" />
            <SkeletonBlock
              className={`shrink-0 rounded-full ${
                density === 'compact'
                  ? 'h-6 w-6'
                  : density === 'comfortable'
                    ? 'mt-0.5 h-7 w-7'
                    : 'mt-0.5 h-8 w-8'
              }`}
            />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-center justify-between gap-3">
                <SkeletonBlock className="h-3 rounded-full" style={{ width: w.sender }} />
                <SkeletonBlock className="h-2.5 w-10 shrink-0 rounded-full" />
              </div>
              {density !== 'compact' && (
                <SkeletonBlock className="h-3 rounded-full" style={{ width: w.subject }} />
              )}
              {density === 'expanded' && (
                <SkeletonBlock className="h-2.5 rounded-full opacity-75" style={{ width: w.snippet }} />
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

export const ThreadReaderSkeleton: React.FC<{
  readerMaxWidth?: string
  isPopout?: boolean
}> = ({ readerMaxWidth = '880px', isPopout = false }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="Loading conversation"
    data-testid="thread-reader-skeleton"
    className="flex h-full flex-1 flex-col overflow-hidden"
    style={{ background: 'var(--bg-main)' }}
  >
    <span className="sr-only">Loading conversation…</span>
    <div
      className="flex items-center justify-between gap-3 border-b px-5 py-2.5"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center gap-2">
        {!isPopout && <SkeletonBlock className="h-9 w-9 rounded-full" />}
        <SkeletonBlock className="h-9 w-56 rounded-full" />
        <SkeletonBlock className="h-9 w-9 rounded-full" />
      </div>
      <SkeletonBlock className="h-4 w-32 rounded-full" />
    </div>

    <div className="flex-1 overflow-hidden px-8 py-6">
      <div className="mx-auto w-full space-y-6" style={{ maxWidth: readerMaxWidth }}>
        <div className="space-y-3">
          <SkeletonBlock className="h-6 w-3/5 rounded-lg" />
          <div className="flex items-center gap-2">
            <SkeletonBlock className="h-3.5 w-36 rounded-full" />
            <SkeletonBlock className="h-5 w-20 rounded-full" />
          </div>
          <div className="flex items-center gap-2 pt-0.5">
            <SkeletonBlock className="h-7 w-64 rounded-full" />
            <SkeletonBlock className="h-7 w-32 rounded-full" />
          </div>
        </div>

        <div className="border-t pt-5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <SkeletonBlock className="h-8 w-8 rounded-full" />
              <div className="space-y-1.5">
                <SkeletonBlock className="h-3.5 w-44 rounded-full" />
                <SkeletonBlock className="h-3 w-32 rounded-full opacity-75" />
              </div>
            </div>
            <SkeletonBlock className="h-3 w-24 rounded-full" />
          </div>

          <div className="mt-5 space-y-2.5">
            <SkeletonBlock className="h-3.5 w-full rounded-full" />
            <SkeletonBlock className="h-3.5 w-11/12 rounded-full" />
            <SkeletonBlock className="h-3.5 w-4/5 rounded-full" />
            <SkeletonBlock className="h-3.5 w-9/12 rounded-full" />
            <SkeletonBlock className="h-3.5 w-2/3 rounded-full" />
          </div>
        </div>
      </div>
    </div>
  </div>
)

export const TodayWaitingSkeleton: React.FC<{ count?: number }> = ({ count = 3 }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="Loading waiting conversations"
    data-testid="today-waiting-skeleton"
    className="space-y-1.5"
  >
    <span className="sr-only">Loading waiting conversations…</span>
    {Array.from({ length: count }).map((_, idx) => (
      <div key={idx} className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <SkeletonBlock className="h-4 w-4 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <SkeletonBlock className="h-3.5 w-32 rounded-full" />
              <SkeletonBlock className="h-4 w-24 rounded-full opacity-75" />
            </div>
            <SkeletonBlock className="h-3 w-3/5 rounded-full opacity-75" />
          </div>
        </div>
        <SkeletonBlock className="h-3 w-12 shrink-0 rounded-full" />
      </div>
    ))}
  </div>
)

export const TodayBriefSkeleton: React.FC<{ maxWidth?: string }> = ({ maxWidth = '820px' }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="Loading Today Brief"
    data-testid="today-brief-skeleton"
    className="flex h-full flex-1 flex-col overflow-hidden px-12 py-10"
  >
    <span className="sr-only">Loading Today Brief…</span>
    <div className="mx-auto w-full" style={{ maxWidth }}>
      <SkeletonBlock className="h-3 w-36 rounded-full" />
      <SkeletonBlock className="mt-2.5 h-8 w-64 rounded-lg" />
      <SkeletonBlock className="mt-2.5 h-4 w-80 rounded-full opacity-80" />

      <div className="mt-5 flex flex-wrap items-center gap-2.5">
        <SkeletonBlock className="h-9 w-32 rounded-full" />
        <SkeletonBlock className="h-9 w-40 rounded-full" />
        <SkeletonBlock className="h-9 w-40 rounded-full" />
      </div>

      <div className="mt-8 space-y-2">
        <SkeletonBlock className="h-3.5 w-48 rounded-full" />
        {[0, 1, 2].map((idx) => (
          <div
            key={idx}
            className="flex items-center justify-between rounded-xl border px-3.5 py-3"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-center gap-3">
              <SkeletonBlock className="h-7 w-1 rounded-full" />
              <div className="space-y-1.5">
                <SkeletonBlock className="h-3.5 w-44 rounded-full" />
                <SkeletonBlock className="h-3 w-32 rounded-full opacity-75" />
              </div>
            </div>
            <SkeletonBlock className="h-6 w-14 rounded-full" />
          </div>
        ))}
      </div>

      <div className="mt-8 space-y-2">
        <SkeletonBlock className="h-3.5 w-36 rounded-full" />
        <TodayWaitingSkeleton count={2} />
      </div>
    </div>
  </div>
)

export const TriageSkeleton: React.FC = () => (
  <div
    role="status"
    aria-busy="true"
    aria-label="Loading triage conversation"
    data-testid="triage-skeleton"
    className="mx-auto max-w-[740px] space-y-5"
  >
    <span className="sr-only">Loading triage conversation…</span>
    <div className="space-y-2.5">
      <SkeletonBlock className="h-6 w-2/3 rounded-lg" />
      <div className="flex items-center gap-2">
        <SkeletonBlock className="h-3.5 w-32 rounded-full" />
        <SkeletonBlock className="h-3.5 w-20 rounded-full opacity-75" />
        <SkeletonBlock className="h-3.5 w-40 rounded-full opacity-75" />
      </div>
    </div>

    <div
      className="flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center gap-2">
        <SkeletonBlock className="h-5 w-16 rounded-full" />
        <SkeletonBlock className="h-5 w-20 rounded-full" />
        <SkeletonBlock className="h-3.5 w-48 rounded-full opacity-75" />
      </div>
      <SkeletonBlock className="h-5 w-20 rounded-lg" />
    </div>

    <div className="space-y-4 pt-2">
      <div className="flex items-center justify-between">
        <SkeletonBlock className="h-3.5 w-36 rounded-full" />
        <SkeletonBlock className="h-3 w-28 rounded-full opacity-75" />
      </div>
      <div className="space-y-2.5">
        <SkeletonBlock className="h-3.5 w-full rounded-full" />
        <SkeletonBlock className="h-3.5 w-11/12 rounded-full" />
        <SkeletonBlock className="h-3.5 w-4/5 rounded-full" />
        <SkeletonBlock className="h-3.5 w-3/4 rounded-full" />
        <SkeletonBlock className="h-3.5 w-1/2 rounded-full" />
      </div>
    </div>
  </div>
)

export const SubscriptionsSkeleton: React.FC<{ count?: number }> = ({ count = 4 }) => (
  <div
    role="status"
    aria-busy="true"
    aria-label="Loading subscriptions"
    data-testid="subscriptions-skeleton"
    className="space-y-2.5"
  >
    <span className="sr-only">Loading newsletter subscriptions…</span>
    {Array.from({ length: count }).map((_, idx) => (
      <div
        key={idx}
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="min-w-[200px] flex-1 space-y-2">
          <SkeletonBlock className="h-4 w-44 rounded-full" />
          <SkeletonBlock className="h-3 w-64 rounded-full opacity-75" />
        </div>
        <div className="flex items-center gap-2">
          <SkeletonBlock className="h-8 w-24 rounded-lg" />
          <SkeletonBlock className="h-8 w-28 rounded-xl" />
        </div>
      </div>
    ))}
  </div>
)
