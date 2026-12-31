import React from 'react'

/** Shown while Google's review of EveryBox is pending; remove it when the review has passed. */
export const GoogleReviewNote: React.FC = () => (
  <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
    Google has not reviewed EveryBox yet, so it shows a warning first. Click <strong>Go to EveryBox (unsafe)</strong> to
    continue (if you do not see it, click <strong>Advanced</strong>). On the last page, click <strong>Select all</strong>{' '}
    so EveryBox can show both your mail and your calendar.
  </p>
)
