import React from 'react'

/** Beside a sign-in button while EveryBox waits for the browser. */
export const CancelSignIn: React.FC = () => (
  <button
    type="button"
    onClick={() => void window.glassmail.cancelSignIn()}
    className="rounded-lg border px-3 py-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
  >
    Cancel
  </button>
)
