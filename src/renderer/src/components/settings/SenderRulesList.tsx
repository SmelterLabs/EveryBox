import React, { useEffect, useState } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import { senderRuleMeaning, type SenderRule } from '../../../../../packages/shared/src/sender-rules'
import { stripHiddenCharacters } from '../../../../../packages/shared/src/classifier'

/** The senders decided about with Spam and Not spam, newest first. */
export const SenderRulesList: React.FC = () => {
  const [rules, setRules] = useState<SenderRule[]>([])
  useEffect(() => {
    void window.glassmail.listSenderRules().then(setRules)
  }, [])

  return (
    <div
      className="rounded-xl border p-4"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center gap-2">
        <ShieldAlert size={14} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
        <h3 className="text-[13px] font-semibold">Spam senders</h3>
        <span
          className="rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
          style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
        >
          {rules.length}
        </span>
      </div>
      <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
        EveryBox sorts new mail from these senders in all your accounts while it is running. Removing one leaves mail that
        was already moved where it is.
      </p>

      {rules.length === 0 ? (
        <div
          data-testid="sender-rules-empty"
          className="mt-3 rounded-lg border px-3 py-2.5 text-[12px]"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          No senders yet. Choose Spam on a message, or Not spam on one in Junk.
        </div>
      ) : (
        <ul
          data-testid="sender-rules-list"
          className="mt-3 max-h-80 divide-y overflow-y-auto rounded-lg border"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          {[...rules].reverse().map((rule) => {
            const name = stripHiddenCharacters(rule.sender)
            return (
              <li
                key={rule.sender}
                className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: 'var(--text-primary)' }}>
                  <bdi>{name}</bdi>
                </span>
                <span className="shrink-0 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {senderRuleMeaning(rule)}
                </span>
                <button
                  type="button"
                  onClick={() => void window.glassmail.removeSenderRule(rule.sender).then(setRules)}
                  aria-label={`Remove ${name} from spam senders`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  <X size={12} />
                  <span>Remove</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
