import React from 'react'
import { Check, Moon, Sun } from 'lucide-react'
import type { AppSettings, UIThemeId } from '../../../../shared/types'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

interface ThemesTabProps {
  draft: AppSettings
  updateAndSave: UpdateAndSaveFn
  showToast: ShowToastFn
}

const THEME_CARDS: {
  id: UIThemeId
  name: string
  badge: string
  desc: string
  highlights: string[]
}[] = [
  {
    id: 'everybox',
    name: 'EveryBox',
    badge: 'Default',
    desc: 'Calm 3-pane workspace with universal natural-language search, Today Brief, and multi-account focus pills.',
    highlights: ['3-pane split view', 'Today Brief home', '5 color palettes']
  },
  {
    id: 'outlook-classic',
    name: 'Outlook Classic',
    badge: 'Microsoft 365 Desktop',
    desc: 'Authentic Classic Outlook Desktop email experience with Office blue title bar, Home Ribbon, left app rail, collapsible account folder trees, blue unread bars, right reading pane, and bottom status bar.',
    highlights: ['Home / View Ribbon', 'Favorites & Folder Tree', 'Right Reading Pane']
  },
  {
    id: 'gmail',
    name: 'Gmail',
    badge: 'Web Experience',
    desc: 'Authentic Gmail experience with floating Compose pill, rounded-pill sidebar, Primary/People/Updates category tabs, dense single-row inbox with hover actions, and full-width conversation view.',
    highlights: ['Full-width inbox & threads', 'Hover quick actions', 'Optional split pane']
  }
]

export const ThemesTab: React.FC<ThemesTabProps> = ({ draft, updateAndSave, showToast }) => {
  const activeUiTheme: UIThemeId = draft.uiTheme || 'everybox'
  const isDarkPalette = ['dark', 'black', 'graphite'].includes(draft.theme)

  return (
    <div className="space-y-6">
      <div>
        <div className="text-[13.5px] font-semibold">Email Experience Theme</div>
        <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Transform EveryBox&apos;s entire email layout, navigation, and visual style while keeping all your accounts,
          unified calendar, and private AI features seamlessly integrated.
        </p>
      </div>

      {/* Quick Light / Dark Mode Switch */}
      <div
        className="flex items-center justify-between rounded-xl border px-4 py-3"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[12.5px] font-semibold">Color Mode</div>
          <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Applies to EveryBox, Outlook Classic (Office Colorful / Dark Gray), and Gmail (Light / Dark).
          </div>
        </div>
        <div
          className="flex items-center rounded-lg border p-0.5"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
        >
          <button
            type="button"
            onClick={() => void updateAndSave({ ...draft, theme: 'light' })}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition"
            style={{
              background: !isDarkPalette ? 'var(--accent-soft)' : 'transparent',
              color: !isDarkPalette ? 'var(--accent-text)' : 'var(--text-secondary)'
            }}
          >
            <Sun size={13} /> Light
          </button>
          <button
            type="button"
            onClick={() => void updateAndSave({ ...draft, theme: 'dark' })}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition"
            style={{
              background: isDarkPalette ? 'var(--accent-soft)' : 'transparent',
              color: isDarkPalette ? 'var(--accent-text)' : 'var(--text-secondary)'
            }}
          >
            <Moon size={13} /> Dark
          </button>
        </div>
      </div>

      {/* Experience Theme Cards */}
      <div className="space-y-3">
        {THEME_CARDS.map((card) => {
          const selected = activeUiTheme === card.id
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => {
                void updateAndSave({ ...draft, uiTheme: card.id })
                showToast(`Switched theme to ${card.name}`)
              }}
              className="flex w-full items-stretch gap-4 rounded-xl border p-4 text-left transition hover:bg-[var(--bg-hover)]"
              style={{
                borderColor: selected ? 'var(--accent)' : 'var(--border-strong)',
                background: selected ? 'var(--accent-soft)' : 'var(--bg-elevated)'
              }}
            >
              {/* Mini Wireframe Preview */}
              <div
                className="flex h-[84px] w-[124px] shrink-0 flex-col overflow-hidden rounded-lg border shadow-sm"
                style={{
                  borderColor: 'var(--border-strong)',
                  background:
                    card.id === 'outlook-classic'
                      ? isDarkPalette
                        ? '#1f1f1f'
                        : '#ffffff'
                      : card.id === 'gmail'
                        ? isDarkPalette
                          ? '#111111'
                          : '#f6f8fc'
                        : isDarkPalette
                          ? '#181e29'
                          : '#ffffff'
                }}
              >
                {card.id === 'outlook-classic' && (
                  <>
                    <div className="h-3 w-full" style={{ background: isDarkPalette ? '#252423' : '#0f6cbd' }} />
                    <div
                      className="flex h-3.5 items-center gap-1 border-b px-1.5"
                      style={{
                        background: isDarkPalette ? '#292827' : '#f3f2f1',
                        borderColor: isDarkPalette ? '#3b3a39' : '#edebe9'
                      }}
                    >
                      <span className="h-2 w-5 rounded-[2px]" style={{ background: '#0f6cbd' }} />
                      <span className="h-1.5 w-3 rounded-[1px]" style={{ background: '#8a8886' }} />
                      <span className="h-1.5 w-3 rounded-[1px]" style={{ background: '#8a8886' }} />
                    </div>
                    <div className="flex flex-1 overflow-hidden">
                      <div
                        className="w-2.5 border-r"
                        style={{
                          background: isDarkPalette ? '#252423' : '#f3f2f1',
                          borderColor: isDarkPalette ? '#3b3a39' : '#edebe9'
                        }}
                      />
                      <div
                        className="w-6 space-y-1 border-r p-1"
                        style={{
                          background: isDarkPalette ? '#201f1e' : '#faf9f8',
                          borderColor: isDarkPalette ? '#3b3a39' : '#edebe9'
                        }}
                      >
                        <div className="h-1 w-full rounded bg-[#0f6cbd]/50" />
                        <div className="h-1 w-4/5 rounded bg-current opacity-20" />
                        <div className="h-1 w-3/4 rounded bg-current opacity-20" />
                      </div>
                      <div
                        className="w-10 space-y-1 border-r p-1"
                        style={{ borderColor: isDarkPalette ? '#3b3a39' : '#edebe9' }}
                      >
                        <div className="h-2.5 border-l-2 border-[#0f6cbd] bg-[#0f6cbd]/10 pl-0.5" />
                        <div className="h-2 bg-current opacity-10" />
                        <div className="h-2 bg-current opacity-10" />
                      </div>
                      <div className="flex-1 space-y-1 p-1.5">
                        <div className="h-1.5 w-3/4 rounded bg-current opacity-25" />
                        <div className="h-1 w-full rounded bg-current opacity-15" />
                        <div className="h-1 w-2/3 rounded bg-current opacity-15" />
                      </div>
                    </div>
                  </>
                )}
                {card.id === 'gmail' && (
                  <>
                    <div className="flex h-4 items-center gap-1.5 px-1.5">
                      <span className="h-2 w-2.5 rounded-[2px]" style={{ background: '#ea4335' }} />
                      <span
                        className="h-2 flex-1 rounded-full"
                        style={{ background: isDarkPalette ? '#282a2c' : '#eaf1fb' }}
                      />
                    </div>
                    <div className="flex flex-1 gap-1 px-1 pb-1">
                      <div className="w-7 space-y-1 pt-0.5">
                        <div
                          className="h-2.5 w-6 rounded-md"
                          style={{ background: isDarkPalette ? '#e3e3e3' : '#c2e7ff' }}
                        />
                        <div
                          className="h-1.5 w-full rounded-r-full"
                          style={{ background: isDarkPalette ? '#394457' : '#d3e3fd' }}
                        />
                        <div className="h-1 w-4/5 rounded bg-current opacity-20" />
                        <div className="h-1 w-3/4 rounded bg-current opacity-20" />
                      </div>
                      <div
                        className="flex-1 space-y-1 rounded-md border p-1"
                        style={{
                          background: isDarkPalette ? '#1e1f20' : '#ffffff',
                          borderColor: isDarkPalette ? '#333' : '#e0e3eb'
                        }}
                      >
                        <div
                          className="flex gap-1 border-b pb-0.5"
                          style={{ borderColor: isDarkPalette ? '#333' : '#e0e3eb' }}
                        >
                          <span className="h-1 w-4 rounded bg-[#0b57d0]" />
                          <span className="h-1 w-4 rounded bg-current opacity-20" />
                        </div>
                        <div className="h-1.5 w-full rounded bg-current opacity-20" />
                        <div className="h-1.5 w-full rounded bg-current opacity-10" />
                        <div className="h-1.5 w-full rounded bg-current opacity-10" />
                        <div className="h-1.5 w-full rounded bg-current opacity-10" />
                      </div>
                    </div>
                  </>
                )}
                {card.id === 'everybox' && (
                  <>
                    <div
                      className="flex h-3.5 items-center justify-center border-b px-2"
                      style={{
                        background: isDarkPalette ? '#11151d' : '#f4f6fa',
                        borderColor: 'var(--border-subtle)'
                      }}
                    >
                      <span className="h-1.5 w-14 rounded-full bg-current opacity-20" />
                    </div>
                    <div className="flex flex-1 overflow-hidden">
                      <div
                        className="w-7 space-y-1 border-r p-1"
                        style={{
                          background: isDarkPalette ? '#11151d' : '#f4f6fa',
                          borderColor: 'var(--border-subtle)'
                        }}
                      >
                        <div className="h-1.5 w-full rounded bg-[#3b82f6]" />
                        <div className="h-1 w-4/5 rounded bg-current opacity-20" />
                        <div className="h-1 w-3/4 rounded bg-current opacity-20" />
                      </div>
                      <div
                        className="w-10 space-y-1 border-r p-1"
                        style={{
                          background: isDarkPalette ? '#151a24' : '#fafbfd',
                          borderColor: 'var(--border-subtle)'
                        }}
                      >
                        <div className="h-2.5 rounded bg-[#3b82f6]/25" />
                        <div className="h-2 rounded bg-current opacity-10" />
                        <div className="h-2 rounded bg-current opacity-10" />
                      </div>
                      <div className="flex-1 space-y-1 p-1.5">
                        <div className="h-1.5 w-3/4 rounded bg-current opacity-25" />
                        <div className="h-1 w-full rounded bg-current opacity-15" />
                        <div className="h-1 w-2/3 rounded bg-current opacity-15" />
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Theme Info */}
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-semibold">{card.name}</span>
                    <span
                      className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                      style={{ background: 'var(--bg-main)', color: 'var(--text-secondary)' }}
                    >
                      {card.badge}
                    </span>
                  </div>
                  {selected && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                      style={{ background: 'var(--accent-btn)', color: '#ffffff' }}
                    >
                      <Check size={11} /> Active
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {card.desc}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {card.highlights.map((h) => (
                    <span
                      key={h}
                      className="rounded-md px-2 py-0.5 text-[10.5px]"
                      style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
                    >
                      {h}
                    </span>
                  ))}
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
