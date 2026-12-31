import React from 'react'

export const EVERYBOX_PRIVACY_POLICY_URL = 'https://github.com/SmelterLabs/EveryBox/blob/main/PRIVACY.md'

/** Shown while Google's review of EveryBox is pending; remove it when the review has passed. */
export const GoogleReviewNote: React.FC = () => (
  <div
    data-testid="google-review-note"
    className="space-y-1.5 text-[12px] leading-relaxed"
    style={{ color: 'var(--text-secondary)' }}
  >
    <p>
      Google shows a warning first because EveryBox is a new app and Google has not finished checking it yet.
    </p>
    <p>
      You type your password only on Google&apos;s page. EveryBox can read, send, and organize your Gmail and Google
      Calendar on this computer; it cannot see your Google password, Drive files, or Photos, and cannot permanently
      delete Gmail.{' '}
      <button
        type="button"
        onClick={() => void window.glassmail.openExternal(EVERYBOX_PRIVACY_POLICY_URL)}
        className="font-medium underline underline-offset-2 transition hover:opacity-80"
        style={{ color: 'var(--accent-text)' }}
      >
        Privacy policy
      </button>
    </p>
    <p>
      To continue on Google&apos;s page, click <strong>Advanced</strong>, then{' '}
      <strong>Go to EveryBox (unsafe)</strong>. On the last page, click <strong>Select all</strong> so both your mail
      and calendar work.
    </p>
  </div>
)
