import React, { useMemo, useState } from 'react'
import { Copy, FolderLock, Mail, Plus, RotateCcw, UserX, X } from 'lucide-react'
import type { Account, AppSettings, Folder } from '../../../../shared/types'
import { stripHiddenCharacters } from '../../../../../packages/shared/src/classifier'
import { AccountBadge } from '../AccountIcon'
import { ToggleSwitch } from './ToggleSwitch'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

export const DEFAULT_MCP_HIDDEN_FOLDERS = ['junk', 'trash', 'drafts'] as const

const STANDARD_MCP_FOLDERS: readonly { key: string; label: string; defaultHidden?: boolean }[] = [
  { key: 'junk', label: 'Junk / Spam', defaultHidden: true },
  { key: 'trash', label: 'Trash', defaultHidden: true },
  { key: 'drafts', label: 'Drafts', defaultHidden: true },
  { key: 'sent', label: 'Sent' },
  { key: 'scheduled', label: 'Scheduled' }
]

const STANDARD_FOLDER_KEYS = new Set(STANDARD_MCP_FOLDERS.map((f) => f.key))

interface McpAgentsTabProps {
  draft: AppSettings
  accounts?: Pick<Account, 'id' | 'name' | 'email' | 'color' | 'icon'>[]
  folders?: Pick<Folder, 'id' | 'accountId' | 'name' | 'path' | 'role' | 'isHidden'>[]
  mcpConfigJson: string
  updateAndSave: UpdateAndSaveFn
  showToast: ShowToastFn
}

export const McpAgentsTab: React.FC<McpAgentsTabProps> = ({
  draft,
  accounts = [],
  folders = [],
  mcpConfigJson,
  updateAndSave,
  showToast
}) => {
  const [folderInput, setFolderInput] = useState('')
  const [senderInput, setSenderInput] = useState('')

  const hiddenAccountIds = useMemo(
    () => (Array.isArray(draft.mcp.hiddenAccountIds) ? draft.mcp.hiddenAccountIds.map((s) => s.trim()).filter(Boolean) : []),
    [draft.mcp.hiddenAccountIds]
  )
  const hiddenAccountSet = useMemo(() => new Set(hiddenAccountIds), [hiddenAccountIds])

  const hiddenFolders = useMemo(
    () => (Array.isArray(draft.mcp.hiddenFolders) ? draft.mcp.hiddenFolders.map((s) => s.trim()).filter(Boolean) : []),
    [draft.mcp.hiddenFolders]
  )
  const hiddenFolderLowerSet = useMemo(
    () => new Set(hiddenFolders.map((f) => f.toLowerCase())),
    [hiddenFolders]
  )

  const hiddenSenders = useMemo(
    () => (Array.isArray(draft.mcp.hiddenSenders) ? draft.mcp.hiddenSenders.map((s) => s.trim()).filter(Boolean) : []),
    [draft.mcp.hiddenSenders]
  )
  const hiddenSenderLowerSet = useMemo(
    () => new Set(hiddenSenders.map((s) => s.toLowerCase())),
    [hiddenSenders]
  )

  const customHiddenFolders = useMemo(
    () => hiddenFolders.filter((f) => !STANDARD_FOLDER_KEYS.has(f.toLowerCase())),
    [hiddenFolders]
  )

  const suggestedCustomFolders = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const f of folders) {
      if (f.role !== 'custom' || f.isHidden) continue
      const label = (f.path || f.name || '').trim()
      if (!label) continue
      const lower = label.toLowerCase()
      if (seen.has(lower) || hiddenFolderLowerSet.has(lower) || STANDARD_FOLDER_KEYS.has(lower)) continue
      seen.add(lower)
      out.push(label)
      if (out.length >= 8) break
    }
    return out
  }, [folders, hiddenFolderLowerSet])

  const missingDefaultFolders = DEFAULT_MCP_HIDDEN_FOLDERS.filter((key) => !hiddenFolderLowerSet.has(key))
  const sharedAccountCount = accounts.filter((a) => !hiddenAccountSet.has(a.id)).length

  const saveMcp = (patch: Partial<AppSettings['mcp']>) =>
    updateAndSave({
      ...draft,
      mcp: {
        ...draft.mcp,
        ...patch
      }
    })

  const handleToggleAccountShared = (accountId: string, share: boolean) => {
    const nextHidden = share
      ? hiddenAccountIds.filter((id) => id !== accountId)
      : hiddenAccountSet.has(accountId)
        ? hiddenAccountIds
        : [...hiddenAccountIds, accountId]
    void saveMcp({ hiddenAccountIds: nextHidden })
  }

  const handleToggleFolderHidden = (folderKey: string, hide: boolean) => {
    const lower = folderKey.trim().toLowerCase()
    const nextHidden = hide
      ? hiddenFolderLowerSet.has(lower)
        ? hiddenFolders
        : [...hiddenFolders, folderKey.trim()]
      : hiddenFolders.filter((f) => f.toLowerCase() !== lower)
    void saveMcp({ hiddenFolders: nextHidden })
  }

  const handleAddHiddenFolder = async (rawName: string) => {
    const trimmed = rawName.trim()
    if (!trimmed) return
    if (hiddenFolderLowerSet.has(trimmed.toLowerCase())) {
      setFolderInput('')
      return
    }
    const ok = await saveMcp({ hiddenFolders: [...hiddenFolders, trimmed] })
    if (ok) setFolderInput('')
  }

  const handleRestoreDefaultFolders = () => {
    if (missingDefaultFolders.length === 0) return
    void saveMcp({ hiddenFolders: [...hiddenFolders, ...missingDefaultFolders] })
  }

  const handleAddHiddenSender = async (rawPattern: string) => {
    const trimmed = rawPattern.trim()
    if (!trimmed || trimmed === '@') return
    if (hiddenSenderLowerSet.has(trimmed.toLowerCase())) {
      setSenderInput('')
      return
    }
    const ok = await saveMcp({ hiddenSenders: [...hiddenSenders, trimmed] })
    if (ok) setSenderInput('')
  }

  const handleRemoveHiddenSender = (pattern: string) => {
    const lower = pattern.toLowerCase()
    void saveMcp({ hiddenSenders: hiddenSenders.filter((s) => s.toLowerCase() !== lower) })
  }

  return (
    <div className="space-y-4">
      {/* Main Read-Only MCP Enable Toggle */}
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
          onChange={(next) => void saveMcp({ enabled: next })}
        />
      </div>

      {/* Shared Accounts */}
      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Mail size={14} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
            <h3 className="text-[13px] font-semibold">Shared Accounts</h3>
            <span
              className="rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
              style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
            >
              {accounts.length === 0 ? '0 accounts' : `${sharedAccountCount} of ${accounts.length} shared`}
            </span>
          </div>
        </div>
        <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Choose which accounts local AI agents can read. Turning an account off hides its mail, search results,
          counts, and calendar events.
        </p>

        {accounts.length === 0 ? (
          <div
            data-testid="mcp-accounts-empty"
            className="mt-3 rounded-lg border px-3 py-2.5 text-[12px]"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            No accounts connected yet.
          </div>
        ) : (
          <ul
            data-testid="mcp-accounts-list"
            className="mt-3 divide-y overflow-hidden rounded-lg border"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            {accounts.map((acc) => {
              const isShared = !hiddenAccountSet.has(acc.id)
              const displayName = stripHiddenCharacters(acc.name || acc.email)
              const displayEmail = stripHiddenCharacters(acc.email)
              return (
                <li
                  key={acc.id}
                  className="flex items-center justify-between gap-3 px-3 py-2.5"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AccountBadge icon={acc.icon} color={acc.color} size="sm" title={displayEmail} />
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        <bdi>{displayName}</bdi>
                      </div>
                      {displayName.toLowerCase() !== displayEmail.toLowerCase() && (
                        <div className="truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          <bdi>{displayEmail}</bdi>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {isShared ? 'Shared' : 'Hidden'}
                    </span>
                    <ToggleSwitch
                      checked={isShared}
                      ariaLabel={`Share ${displayEmail} with local AI agents`}
                      testId={`mcp-account-toggle-${acc.id}`}
                      onChange={(next) => handleToggleAccountShared(acc.id, next)}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Hidden Folders */}
      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <FolderLock size={14} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
              <h3 className="text-[13px] font-semibold">Hidden Folders</h3>
              <span
                className="rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
                style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
              >
                {hiddenFolders.length}
              </span>
            </div>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Messages in hidden folders or labels are excluded from agent searches, counts, and thread reads. Junk,
              Trash, and Drafts are hidden by default.
            </p>
          </div>
          {missingDefaultFolders.length > 0 && (
            <button
              type="button"
              data-testid="mcp-restore-default-folders-btn"
              onClick={handleRestoreDefaultFolders}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
            >
              <RotateCcw size={12} />
              <span>Restore defaults</span>
            </button>
          )}
        </div>

        <ul
          data-testid="mcp-standard-folders-list"
          className="mt-3 divide-y overflow-hidden rounded-lg border"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          {STANDARD_MCP_FOLDERS.map((folder) => {
            const isHidden = hiddenFolderLowerSet.has(folder.key)
            return (
              <li
                key={folder.key}
                className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span style={{ color: 'var(--text-primary)' }}>{folder.label}</span>
                  {folder.defaultHidden && (
                    <span
                      className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ background: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                    >
                      Default
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {isHidden ? 'Hidden' : 'Visible'}
                  </span>
                  <ToggleSwitch
                    checked={isHidden}
                    ariaLabel={`Hide ${folder.label} from local AI agents`}
                    testId={`mcp-folder-toggle-${folder.key}`}
                    onChange={(next) => handleToggleFolderHidden(folder.key, next)}
                  />
                </div>
              </li>
            )
          })}
        </ul>

        <form
          className="mt-3 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void handleAddHiddenFolder(folderInput)
          }}
        >
          <input
            type="text"
            value={folderInput}
            onChange={(e) => setFolderInput(e.target.value)}
            placeholder="Custom folder or label (e.g. Legal, HR, Taxes)"
            aria-label="Hide custom folder or label from local AI agents"
            data-testid="mcp-hidden-folder-input"
            className="min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-[12.5px]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)'
            }}
          />
          <button
            type="submit"
            disabled={!folderInput.trim()}
            data-testid="mcp-add-hidden-folder-btn"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 text-[12px] font-medium transition hover:opacity-90 disabled:opacity-45"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <Plus size={13} />
            <span>Hide folder</span>
          </button>
        </form>

        {suggestedCustomFolders.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Quick hide:
            </span>
            {suggestedCustomFolders.map((name) => {
              const display = stripHiddenCharacters(name)
              return (
                <button
                  key={name.toLowerCase()}
                  type="button"
                  onClick={() => void handleAddHiddenFolder(name)}
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  <Plus size={10} />
                  <bdi>{display}</bdi>
                </button>
              )
            })}
          </div>
        )}

        {customHiddenFolders.length > 0 && (
          <ul
            data-testid="mcp-custom-hidden-folders-list"
            className="mt-2.5 divide-y overflow-hidden rounded-lg border"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            {customHiddenFolders.map((folderName) => {
              const display = stripHiddenCharacters(folderName)
              return (
                <li
                  key={folderName.toLowerCase()}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <span className="min-w-0 truncate font-mono text-[12px]" style={{ color: 'var(--text-primary)' }}>
                    <bdi>{display}</bdi>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleToggleFolderHidden(folderName, false)}
                    aria-label={`Unhide folder ${display}`}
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

      {/* Hidden Senders & Domains */}
      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2">
          <UserX size={14} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
          <h3 className="text-[13px] font-semibold">Hidden Senders &amp; Domains</h3>
          <span
            className="rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
            style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
          >
            {hiddenSenders.length}
          </span>
        </div>
        <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Keep mail involving specific addresses or domains (including subdomains and Bcc recipients) invisible to
          local agents.
        </p>

        <form
          className="mt-3 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void handleAddHiddenSender(senderInput)
          }}
        >
          <input
            type="text"
            value={senderInput}
            onChange={(e) => setSenderInput(e.target.value)}
            placeholder="alice@example.com or @company.com"
            aria-label="Hide sender or domain from local AI agents"
            data-testid="mcp-hidden-sender-input"
            className="min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-[12.5px]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)'
            }}
          />
          <button
            type="submit"
            disabled={!senderInput.trim() || senderInput.trim() === '@'}
            data-testid="mcp-add-hidden-sender-btn"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 text-[12px] font-medium transition hover:opacity-90 disabled:opacity-45"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <Plus size={13} />
            <span>Hide sender</span>
          </button>
        </form>

        {hiddenSenders.length === 0 ? (
          <div
            data-testid="mcp-hidden-senders-empty"
            className="mt-3 rounded-lg border px-3 py-2.5 text-[12px]"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            No hidden senders yet. Add an email address or @domain above to keep those conversations private from
            local agents.
          </div>
        ) : (
          <ul
            data-testid="mcp-hidden-senders-list"
            className="mt-3 divide-y overflow-hidden rounded-lg border"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            {hiddenSenders.map((sender) => {
              const display = stripHiddenCharacters(sender)
              return (
                <li
                  key={sender.toLowerCase()}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <span className="min-w-0 truncate font-mono text-[12px]" style={{ color: 'var(--text-primary)' }}>
                    <bdi>{display}</bdi>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveHiddenSender(sender)}
                    aria-label={`Unhide sender ${display}`}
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

      {/* MCP Server Configuration */}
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
