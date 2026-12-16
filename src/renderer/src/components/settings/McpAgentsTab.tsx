import React from 'react'
import { Copy } from 'lucide-react'
import type { AppSettings } from '../../../../shared/types'
import { ToggleSwitch } from './ToggleSwitch'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

interface McpAgentsTabProps {
  draft: AppSettings
  mcpConfigJson: string
  updateAndSave: UpdateAndSaveFn
  showToast: ShowToastFn
}

export const McpAgentsTab: React.FC<McpAgentsTabProps> = ({
  draft,
  mcpConfigJson,
  updateAndSave,
  showToast
}) => {
  return (
    <div className="space-y-4">
      <div
        className="flex items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13.5px] font-semibold">Allow local AI agents (MCP) to read my mail</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Strict read-only access for Claude Code, Antigravity, or Cursor. Zero send or delete tools.
          </div>
        </div>
        <ToggleSwitch
          checked={draft.mcp.enabled}
          ariaLabel="Allow local AI agents (MCP) to read my mail"
          testId="mcp-enabled-toggle"
          onChange={(next) =>
            void updateAndSave({ ...draft, mcp: { ...draft.mcp, enabled: next } })
          }
        />
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
            MCP Server Configuration (paste into Claude Code / Cursor / Antigravity)
          </span>
          <button
            type="button"
            onClick={() => {
              void window.glassmail.copyMcpConfig()
              showToast('Copied MCP configuration')
            }}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-medium"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <Copy size={12} /> Copy JSON
          </button>
        </div>
        <pre
          className="overflow-x-auto rounded-xl border p-3 font-mono text-[11.5px]"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          {mcpConfigJson}
        </pre>
      </div>
    </div>
  )
}
