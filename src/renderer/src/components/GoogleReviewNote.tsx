import React from 'react'

/** Shown while Google's review of EveryBox is pending; remove it when the review has passed. */
export const GoogleReviewNote: React.FC = () => (
  <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
    Google has not reviewed EveryBox yet, so it shows a warning first. To continue, click <strong>Advanced</strong>,
    then <strong>Go to EveryBox</strong>.
  </p>
)
