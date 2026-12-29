import React from 'react'
import { Check, Info, Layout } from 'lucide-react'
import type {
  Account,
  AccountRowStyle,
  AccountSwitchBehavior,
  AppSettings,
  ListDensity,
  ReaderWidth,
  ThemeId
} from '../../../../shared/types'
import { RegionSettings } from './RegionSettings'
import { ToggleSwitch } from './ToggleSwitch'
import type { UpdateAndSaveFn } from './types'

interface AppearanceTabProps {
  draft: AppSettings
  setDraft: React.Dispatch<React.SetStateAction<AppSettings | null>>
  accounts: Account[]
  updateAndSave: UpdateAndSaveFn
  setDefaultSendingAccount: (accountId: string | null) => Promise<void>
  onOpenThemes: () => void
}

interface PaletteSwatchDef {
  id: ThemeId
  label: string
  mode: 'dark' | 'light'
  sidebar: string
  list: string
  main: string
  selected: string
  border: string
  text: string
  accent: string
}

const PALETTE_SWATCHES: PaletteSwatchDef[] = [
  {
    id: 'dark',
    label: 'Dark',
    mode: 'dark',
    sidebar: '#11151d',
    list: '#151a24',
    main: '#181e29',
    selected: '#1c2f4f',
    border: 'rgba(210, 225, 255, 0.14)',
    text: '#eef2f9',
    accent: '#3b82f6'
  },
  {
    id: 'black',
    label: 'Black',
    mode: 'dark',
    sidebar: '#000000',
    list: '#07080a',
    main: '#0b0d11',
    selected: '#162642',
    border: 'rgba(210, 225, 255, 0.16)',
    text: '#f4f7fb',
    accent: '#3b82f6'
  },
  {
    id: 'graphite',
    label: 'Graphite',
    mode: 'dark',
    sidebar: '#14181f',
    list: '#181d26',
    main: '#1c222c',
    selected: '#20324d',
    border: 'rgba(210, 225, 255, 0.15)',
    text: '#eef2f8',
    accent: '#3b82f6'
  },
  {
    id: 'light',
    label: 'Light',
    mode: 'light',
    sidebar: '#f4f6fa',
    list: '#fafbfd',
    main: '#ffffff',
    selected: '#dbeafe',
    border: 'rgba(15, 23, 42, 0.13)',
    text: '#0f172a',
    accent: '#2563eb'
  },
  {
    id: 'paper',
    label: 'Paper',
    mode: 'light',
    sidebar: '#f0eee9',
    list: '#f6f5f0',
    main: '#fbfaf7',
    selected: '#dce8fb',
    border: 'rgba(30, 41, 59, 0.16)',
    text: '#1c222b',
    accent: '#2563eb'
  }
]

export const AppearanceTab: React.FC<AppearanceTabProps> = ({
  draft,
  setDraft,
  accounts,
  updateAndSave,
  setDefaultSendingAccount,
  onOpenThemes
}) => {
  const uiTheme = draft.uiTheme || 'everybox'
  const isAlternateShell = uiTheme === 'outlook-classic' || uiTheme === 'gmail'

  return (
    <div className="space-y-6">
      {/* Experience Theme summary */}
      <div
        className="flex items-center justify-between gap-3 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Experience Theme</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Currently using{' '}
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {uiTheme === 'outlook-classic'
                ? 'Outlook Classic'
                : uiTheme === 'gmail'
                  ? 'Gmail'
                  : 'EveryBox (Default)'}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenThemes}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--accent-text)' }}
        >
          <Layout size={13} /> Open Themes
        </button>
      </div>

      {/* Color Palette with Visual Mini 3-Pane Swatches */}
      <div>
        <label className="mb-2 block text-[13px] font-semibold">Color Palette</label>
        <div className="grid grid-cols-5 gap-2.5">
          {PALETTE_SWATCHES.map((palette) => {
            const active = draft.theme === palette.id
            return (
              <button
                key={palette.id}
                type="button"
                aria-pressed={active}
                data-testid={`palette-option-${palette.id}`}
                onClick={() => void updateAndSave({ ...draft, theme: palette.id })}
                className="flex flex-col items-stretch gap-2 rounded-xl border p-2.5 text-left transition hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                {/* Mini 3-Pane Surface & Accent Preview Swatch */}
                <div
                  data-testid={`palette-swatch-${palette.id}`}
                  aria-hidden="true"
                  className="flex h-[54px] w-full flex-col overflow-hidden rounded-lg border shadow-sm"
                  style={{
                    background: palette.main,
                    borderColor: palette.border,
                    color: palette.text
                  }}
                >
                  {/* Top Chrome Bar */}
                  <div
                    className="flex h-2.5 items-center justify-center border-b px-1.5"
                    style={{ background: palette.sidebar, borderColor: palette.border }}
                  >
                    <span className="h-1 w-8 rounded-full bg-current opacity-20" />
                  </div>
                  {/* 3-Pane Body */}
                  <div className="flex flex-1 overflow-hidden">
                    {/* Sidebar Pane */}
                    <div
                      className="w-[24%] space-y-1 border-r p-1"
                      style={{ background: palette.sidebar, borderColor: palette.border }}
                    >
                      <div className="h-1.5 w-full rounded-[2px]" style={{ background: palette.accent }} />
                      <div className="h-1 w-4/5 rounded bg-current opacity-25" />
                      <div className="h-1 w-3/5 rounded bg-current opacity-15" />
                    </div>
                    {/* List Pane */}
                    <div
                      className="w-[34%] space-y-1 border-r p-1"
                      style={{ background: palette.list, borderColor: palette.border }}
                    >
                      <div
                        className="h-2 rounded-[2px] border-l-2"
                        style={{ background: palette.selected, borderColor: palette.accent }}
                      />
                      <div className="h-1.5 rounded-[2px] bg-current opacity-12" />
                      <div className="h-1.5 rounded-[2px] bg-current opacity-12" />
                    </div>
                    {/* Main Reading Canvas */}
                    <div className="flex-1 space-y-1 p-1.5" style={{ background: palette.main }}>
                      <div className="h-1.5 w-3/4 rounded bg-current opacity-30" />
                      <div className="h-1 w-full rounded bg-current opacity-15" />
                      <div className="h-1 w-2/3 rounded bg-current opacity-15" />
                    </div>
                  </div>
                </div>

                {/* Label + Active Check */}
                <div className="flex items-center justify-between px-0.5 text-[12px] font-medium">
                  <span style={{ color: active ? 'var(--accent-text)' : 'var(--text-primary)' }}>{palette.label}</span>
                  {active && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                </div>
              </button>
            )
          })}
        </div>

        {/* Clear Shell Theme Pairing Note for Outlook Classic / Gmail */}
        {isAlternateShell && (
          <div
            data-testid="shell-theme-pairing-note"
            className="mt-2.5 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[12px]"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
          >
            <Info size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
            <span>
              {uiTheme === 'outlook-classic' ? (
                <>
                  <strong>Outlook Classic</strong> uses its own Office Colorful (Light) and Dark Gray (Dark) theme
                  pairing. Selecting <strong>Light</strong> or <strong>Paper</strong> applies Office Colorful; selecting{' '}
                  <strong>Dark</strong>, <strong>Black</strong>, or <strong>Graphite</strong> applies Office Dark Gray.
                </>
              ) : (
                <>
                  <strong>Gmail</strong> uses its own Light and Dark theme pairing. Selecting <strong>Light</strong> or{' '}
                  <strong>Paper</strong> applies Gmail Light; selecting <strong>Dark</strong>, <strong>Black</strong>,
                  or <strong>Graphite</strong> applies Gmail Dark.
                </>
              )}
            </span>
          </div>
        )}
      </div>

      {/* Message List Density */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">Message List Density</label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Choose how many lines each conversation shows in your inbox list. You can also switch this anytime from the
          list header.
        </p>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'compact', label: 'Compact', desc: '1 line · Sender only' },
              { id: 'comfortable', label: 'Comfortable', desc: '2 lines · Sender & subject' },
              { id: 'expanded', label: 'Expanded', desc: '3 lines · With preview' }
            ] as { id: ListDensity; label: string; desc: string }[]
          ).map((opt) => {
            const active = (draft.listDensity || 'expanded') === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateAndSave({ ...draft, listDensity: opt.id })}
                className="flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                <div className="flex w-full items-center justify-between text-[12.5px] font-semibold">
                  <span>{opt.label}</span>
                  {active && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {opt.desc}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Day & Date Separators */}
      <div
        className="flex items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Day &amp; Date Separators</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Group messages with collapsible headers (Today, Yesterday, weekday, Last Week, Two Weeks Ago, Three Weeks
            Ago, Earlier This Month, Last Month, Older) across all themes.
          </div>
        </div>
        <ToggleSwitch
          checked={draft.showDateGroups !== false}
          ariaLabel="Day & Date Separators"
          testId="appearance-date-groups-toggle"
          onChange={(next) => void updateAndSave({ ...draft, showDateGroups: next })}
        />
      </div>

      {/* Smart Intent Bar */}
      <div
        className="flex items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Smart Intent Bar (Autopilot &amp; Command Palette)</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Show clickable color-coded slots and live Inbox hover previews when building Autopilot rules or running
            quick actions in Ctrl+K. Runs 100% locally with zero AI calls.
          </div>
        </div>
        <ToggleSwitch
          checked={draft.smartIntentBar !== false}
          ariaLabel="Smart Intent Bar (Autopilot & Command Palette)"
          testId="appearance-smart-intent-toggle"
          onChange={(next) => void updateAndSave({ ...draft, smartIntentBar: next })}
        />
      </div>

      {/* Account Color Style */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">Account Color Style</label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Choose how each account&apos;s color stands out in your message list. Assign symbols by right-clicking any
          account in the sidebar.
        </p>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'gradient', label: 'Gradient wash', desc: 'Left rail + soft color fade' },
              { id: 'bar', label: 'Accent bar', desc: 'Crisp left edge rail only' },
              { id: 'dot', label: 'Symbol / dot', desc: 'Minimal badge on avatar' }
            ] as { id: AccountRowStyle; label: string; desc: string }[]
          ).map((opt) => {
            const active = (draft.accountRowStyle || 'gradient') === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateAndSave({ ...draft, accountRowStyle: opt.id })}
                className="flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                <div className="flex w-full items-center justify-between text-[12.5px] font-semibold">
                  <span>{opt.label}</span>
                  {active && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {opt.desc}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Email Body Width */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">Email Body Width</label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Control how much horizontal space emails use in the reading pane.
        </p>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'narrow', label: 'Narrow', desc: 'Focused column (640px)' },
              { id: 'comfortable', label: 'Comfortable', desc: 'Balanced & slightly larger' },
              { id: 'wide', label: 'Wide', desc: 'Full width & larger centered view' }
            ] as { id: ReaderWidth; label: string; desc: string }[]
          ).map((opt) => {
            const active = (draft.readerWidth || 'comfortable') === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateAndSave({ ...draft, readerWidth: opt.id })}
                className="flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                <div className="flex w-full items-center justify-between text-[12.5px] font-semibold">
                  <span>{opt.label}</span>
                  {active && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {opt.desc}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* When Switching Accounts */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">When Switching Accounts</label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Choose what opens when you switch accounts while reading an email. If Inbox Home is already open, it stays on
          Inbox Home.
        </p>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'first-email', label: 'Newest Email', desc: 'Open the top email in that account' },
              { id: 'last-email', label: 'Last Viewed Email', desc: 'Resume your last email in that account' },
              { id: 'home', label: 'Inbox Home', desc: 'Show Today Brief & triage summary' }
            ] as { id: AccountSwitchBehavior; label: string; desc: string }[]
          ).map((opt) => {
            const active = (draft.accountSwitchBehavior || 'first-email') === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateAndSave({ ...draft, accountSwitchBehavior: opt.id })}
                className="flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                <div className="flex w-full items-center justify-between text-[12.5px] font-semibold">
                  <span>{opt.label}</span>
                  {active && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {opt.desc}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      <RegionSettings draft={draft} updateAndSave={updateAndSave} />

      {/* Undo Send Window */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">Undo Send Window (seconds)</label>
        <input
          type="number"
          min={0}
          max={30}
          value={draft.undoSendSeconds}
          onChange={(e) =>
            void updateAndSave({ ...draft, undoSendSeconds: Math.max(0, Math.min(30, Number(e.target.value))) })
          }
          className="w-28 rounded-lg border bg-transparent px-3 py-1.5 text-[13px] outline-none"
          style={{ borderColor: 'var(--border-strong)' }}
        />
      </div>

      {/* Check Gmail and Microsoft for New Mail */}
      <div>
        <label className="mb-1 block text-[13px] font-semibold">Check Gmail and Microsoft for New Mail</label>
        <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          IMAP accounts show new mail the moment it arrives. Gmail and Microsoft accounts are checked on this
          timer; a shorter time shows sign-in codes sooner and uses a little more network data.
        </p>
        <select
          value={draft.gmailCheckSeconds}
          onChange={(e) => void updateAndSave({ ...draft, gmailCheckSeconds: Number(e.target.value) })}
          className="w-48 rounded-lg border px-3 py-1.5 text-[13px] outline-none"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
        >
          {[5, 10, 15, 30, 60].map((s) => (
            <option key={s} value={s}>
              Every {s} seconds{s === 15 ? ' (default)' : ''}
            </option>
          ))}
        </select>
      </div>

      {/* Default Sending Account */}
      {accounts.length > 1 && (
        <div>
          <label className="mb-1 block text-[13px] font-semibold">Default Sending Account</label>
          <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Used when composing a new message from All Accounts. Soloed accounts and workspaces still use their own
            primary account.
          </p>
          <select
            value={draft.defaultSendingAccountId || ''}
            onChange={(e) => {
              const accountId = e.target.value || null
              setDraft({ ...draft, defaultSendingAccountId: accountId || undefined })
              void setDefaultSendingAccount(accountId)
            }}
            className="w-72 max-w-full rounded-lg border px-3 py-1.5 text-[13px] outline-none"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
          >
            <option value="">First enabled account (automatic)</option>
            {accounts
              .filter((a) => a.isEnabled)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.email})
                </option>
              ))}
          </select>
        </div>
      )}
    </div>
  )
}
