import React, { useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { Snippet } from '../../../../shared/types'

interface SnippetsTabProps {
  snippets: Snippet[]
  refreshAll: () => Promise<void>
}

export const SnippetsTab: React.FC<SnippetsTabProps> = ({ snippets, refreshAll }) => {
  const [snipTitle, setSnipTitle] = useState('')
  const [snipBody, setSnipBody] = useState('')

  return (
    <div className="space-y-4">
      <div
        className="space-y-2 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <input
          placeholder="Snippet title (e.g. Next week availability)"
          value={snipTitle}
          onChange={(e) => setSnipTitle(e.target.value)}
          className="w-full rounded-lg border bg-transparent px-3 py-1.5 text-[13px] outline-none"
          style={{ borderColor: 'var(--border-strong)' }}
        />
        <textarea
          rows={3}
          placeholder="Snippet text…"
          value={snipBody}
          onChange={(e) => setSnipBody(e.target.value)}
          className="w-full rounded-lg border bg-transparent px-3 py-1.5 text-[13px] outline-none"
          style={{ borderColor: 'var(--border-strong)' }}
        />
        <button
          type="button"
          onClick={async () => {
            if (!snipTitle.trim() || !snipBody.trim()) return
            await window.glassmail.saveSnippet({
              id: `snip-${Date.now()}`,
              title: snipTitle.trim(),
              shortcut: '/' + snipTitle.toLowerCase().replace(/\s+/g, ''),
              body: snipBody.trim()
            })
            setSnipTitle('')
            setSnipBody('')
            await refreshAll()
          }}
          className="rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white"
          style={{ background: 'var(--accent-btn)' }}
        >
          Add snippet
        </button>
      </div>

      <div className="space-y-2">
        {snippets.map((s) => (
          <div
            key={s.id}
            className="flex items-start justify-between rounded-xl border p-3"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div>
              <div className="text-[13px] font-semibold">{s.title}</div>
              <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {s.body}
              </div>
            </div>
            <button
              type="button"
              onClick={async () => {
                await window.glassmail.deleteSnippet(s.id)
                await refreshAll()
              }}
              className="rounded p-1 hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--danger)' }}
              aria-label={`Delete snippet ${s.title}`}
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
