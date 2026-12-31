import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Clock, Search, X } from 'lucide-react'
import {
  EMOJI_CATEGORIES,
  getEmojiEntry,
  getEmojisByCategory,
  loadRecentEmojis,
  recordRecentEmoji,
  searchEmojis,
  type EmojiCategoryId,
  type EmojiEntry
} from '../utils/emoji'

const EMOJI_FONT_FAMILY = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif'

export interface EmojiPickerProps {
  onSelect: (emoji: string, options: { keepOpen: boolean }) => void
  onClose: () => void
}

type ActiveTab = 'recent' | EmojiCategoryId

export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onSelect, onClose }) => {
  const [query, setQuery] = useState('')
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => loadRecentEmojis())
  const [activeTab, setActiveTab] = useState<ActiveTab>(() =>
    loadRecentEmojis().length > 0 ? 'recent' : 'smileys'
  )
  const [previewEntry, setPreviewEntry] = useState<EmojiEntry | null>(null)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sectionRefs = useRef<Partial<Record<ActiveTab, HTMLDivElement | null>>>({})

  useEffect(() => {
    searchInputRef.current?.focus()
  }, [])

  const trimmedQuery = query.trim()

  const searchResults = useMemo(
    () => (trimmedQuery ? searchEmojis(trimmedQuery) : []),
    [trimmedQuery]
  )

  const recentEntries = useMemo<EmojiEntry[]>(
    () =>
      recentEmojis.map(
        (emoji) =>
          getEmojiEntry(emoji) ?? {
            emoji,
            name: emoji,
            category: 'smileys',
            keywords: []
          }
      ),
    [recentEmojis]
  )

  const categorySections = useMemo(
    () =>
      EMOJI_CATEGORIES.map((category) => ({
        category,
        entries: getEmojisByCategory(category.id)
      })),
    []
  )

  const handlePick = (emoji: string, keepOpen: boolean) => {
    setRecentEmojis(recordRecentEmoji(emoji))
    onSelect(emoji, { keepOpen })
  }

  const scrollToSection = (tab: ActiveTab) => {
    setActiveTab(tab)
    const sectionEl = sectionRefs.current[tab]
    const scrollEl = scrollRef.current
    if (sectionEl && scrollEl) {
      scrollEl.scrollTop = Math.max(0, sectionEl.offsetTop - scrollEl.offsetTop - 4)
    }
  }

  const handleScroll = () => {
    if (trimmedQuery) return
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    const scrollTop = scrollEl.scrollTop + scrollEl.offsetTop + 24
    const orderedTabs: ActiveTab[] = [
      ...(recentEntries.length > 0 ? (['recent'] as ActiveTab[]) : []),
      ...EMOJI_CATEGORIES.map((c) => c.id)
    ]
    let current: ActiveTab = orderedTabs[0] || 'smileys'
    for (const tab of orderedTabs) {
      const el = sectionRefs.current[tab]
      if (el && el.offsetTop <= scrollTop) {
        current = tab
      }
    }
    setActiveTab((prev) => (prev === current ? prev : current))
  }

  return (
    <div
      data-testid="emoji-picker"
      role="dialog"
      aria-label="Emoji picker"
      onClick={(e) => e.stopPropagation()}
      className="composer-emoji-picker absolute z-30 flex w-[336px] max-w-[calc(100%-32px)] max-h-[min(356px,calc(100%-74px))] flex-col overflow-hidden rounded-xl border shadow-2xl"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: 'var(--border-strong)',
        color: 'var(--text-primary)'
      }}
    >
      {/* Search header */}
      <div
        className="flex shrink-0 items-center gap-1.5 border-b px-2.5 py-2"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 py-1 transition focus-within:border-[var(--accent)]"
          style={{
            background: 'var(--bg-main)',
            borderColor: 'var(--border-subtle)'
          }}
        >
          <Search size={13} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && trimmedQuery && searchResults.length > 0) {
                e.preventDefault()
                e.stopPropagation()
                handlePick(searchResults[0].emoji, e.shiftKey)
              }
            }}
            placeholder="Search emojis…"
            aria-label="Search emojis"
            className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
              className="rounded p-0.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Clear emoji search"
              title="Clear search"
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close emoji picker"
          title="Close (Esc)"
        >
          <X size={13} />
        </button>
      </div>

      {/* Category quick-jump tabs */}
      {!trimmedQuery && (
        <div
          className="flex shrink-0 items-center justify-between gap-0.5 border-b px-2 py-1"
          style={{ borderColor: 'var(--border-subtle)' }}
          role="tablist"
          aria-label="Emoji categories"
        >
          {recentEntries.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'recent'}
              aria-label="Recently used"
              title="Recently used"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => scrollToSection('recent')}
              className="flex h-7 flex-1 items-center justify-center rounded-md transition hover:bg-[var(--bg-hover)]"
              style={{
                background: activeTab === 'recent' ? 'var(--accent-soft)' : 'transparent',
                color: activeTab === 'recent' ? 'var(--accent)' : 'var(--text-muted)'
              }}
            >
              <Clock size={13} />
            </button>
          )}
          {EMOJI_CATEGORIES.map((category) => {
            const active = activeTab === category.id
            return (
              <button
                key={category.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={category.label}
                title={category.label}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => scrollToSection(category.id)}
                className="flex h-7 flex-1 items-center justify-center rounded-md text-[14px] leading-none transition hover:bg-[var(--bg-hover)]"
                style={{
                  fontFamily: EMOJI_FONT_FAMILY,
                  background: active ? 'var(--accent-soft)' : 'transparent'
                }}
              >
                {category.icon}
              </button>
            )
          })}
        </div>
      )}

      {/* Scrollable emoji grid */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onMouseLeave={() => setPreviewEntry(null)}
        className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2"
      >
        {trimmedQuery ? (
          searchResults.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center py-8 text-center text-[12px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>No emojis match “{trimmedQuery}”</span>
            </div>
          ) : (
            <div>
              <div
                className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Results ({searchResults.length})
              </div>
              <div className="grid grid-cols-8 gap-0.5">
                {searchResults.map((entry) => (
                  <button
                    key={entry.emoji}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => handlePick(entry.emoji, e.shiftKey)}
                    onMouseEnter={() => setPreviewEntry(entry)}
                    onFocus={() => setPreviewEntry(entry)}
                    aria-label={entry.name}
                    title={entry.name}
                    className="flex h-8 w-full items-center justify-center rounded-lg text-[18px] leading-none transition hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] focus:outline-none"
                    style={{ fontFamily: EMOJI_FONT_FAMILY }}
                  >
                    {entry.emoji}
                  </button>
                ))}
              </div>
            </div>
          )
        ) : (
          <div className="space-y-3">
            {recentEntries.length > 0 && (
              <div
                ref={(el) => {
                  sectionRefs.current.recent = el
                }}
                data-testid="emoji-recent-section"
              >
                <div
                  className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Recently used
                </div>
                <div className="grid grid-cols-8 gap-0.5">
                  {recentEntries.map((entry) => (
                    <button
                      key={`recent-${entry.emoji}`}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => handlePick(entry.emoji, e.shiftKey)}
                      onMouseEnter={() => setPreviewEntry(entry)}
                      onFocus={() => setPreviewEntry(entry)}
                      aria-label={entry.name}
                      title={entry.name}
                      className="flex h-8 w-full items-center justify-center rounded-lg text-[18px] leading-none transition hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] focus:outline-none"
                      style={{ fontFamily: EMOJI_FONT_FAMILY }}
                    >
                      {entry.emoji}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {categorySections.map(({ category, entries }) => (
              <div
                key={category.id}
                ref={(el) => {
                  sectionRefs.current[category.id] = el
                }}
              >
                <div
                  className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {category.label}
                </div>
                <div className="grid grid-cols-8 gap-0.5">
                  {entries.map((entry) => (
                    <button
                      key={entry.emoji}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => handlePick(entry.emoji, e.shiftKey)}
                      onMouseEnter={() => setPreviewEntry(entry)}
                      onFocus={() => setPreviewEntry(entry)}
                      aria-label={entry.name}
                      title={entry.name}
                      className="flex h-8 w-full items-center justify-center rounded-lg text-[18px] leading-none transition hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] focus:outline-none"
                      style={{ fontFamily: EMOJI_FONT_FAMILY }}
                    >
                      {entry.emoji}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Preview / hint footer */}
      <div
        className="flex h-8 shrink-0 items-center justify-between gap-2 border-t px-3 text-[11px]"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-main)',
          color: 'var(--text-muted)'
        }}
      >
        {previewEntry ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-[15px] leading-none" style={{ fontFamily: EMOJI_FONT_FAMILY }}>
              {previewEntry.emoji}
            </span>
            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
              {previewEntry.name}
            </span>
          </div>
        ) : (
          <span className="truncate">Tip: type :) + Space to convert</span>
        )}
        <span className="shrink-0 text-[10px] opacity-80">Shift+Click keeps open</span>
      </div>
    </div>
  )
}
