import React, { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'

export const SEARCH_BAR_DEBOUNCE_MS = 180

export interface SearchBarInputProps {
  inputRef?: React.RefObject<HTMLInputElement | null>
  placeholder: string
  ariaLabel?: string
  debounceMs?: number
  formClassName?: string
  formStyle?: React.CSSProperties
  inputClassName?: string
  inputStyle?: React.CSSProperties
  icon?: React.ReactNode
  clearButtonClassName?: string
  clearButtonStyle?: React.CSSProperties
  clearIconSize?: number
  clearIconStyle?: React.CSSProperties
  leftSlot?: React.ReactNode
  rightSlot?: React.ReactNode
}

export const SearchBarInput: React.FC<SearchBarInputProps> = React.memo(function SearchBarInput({
  inputRef,
  placeholder,
  ariaLabel = 'Search emails',
  debounceMs = SEARCH_BAR_DEBOUNCE_MS,
  formClassName,
  formStyle,
  inputClassName,
  inputStyle,
  icon,
  clearButtonClassName,
  clearButtonStyle,
  clearIconSize = 13,
  clearIconStyle,
  leftSlot,
  rightSlot
}) {
  const searchQuery = useAppStore((s) => s.searchQuery)
  const activeMailbox = useAppStore((s) => s.activeMailbox)
  const activeFolderName = useAppStore((s) => s.activeFolderName)
  const activeAccountIds = useAppStore((s) => s.activeAccountIds)
  const switchingMailbox = useAppStore((s) => s.switchingMailbox)
  const runSearch = useAppStore((s) => s.runSearch)
  const clearSearch = useAppStore((s) => s.clearSearch)

  const [draft, setDraft] = useState(searchQuery)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastDispatchedRef = useRef(searchQuery)
  const draftRef = useRef(draft)
  draftRef.current = draft

  const cancelDebounce = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => cancelDebounce, [cancelDebounce])

  // Sync from store when searchQuery changes programmatically (sender click, search pill dismiss, mailbox switch, external clear).
  useEffect(() => {
    if (searchQuery === lastDispatchedRef.current) return
    lastDispatchedRef.current = searchQuery
    cancelDebounce()
    setDraft(searchQuery)
  }, [searchQuery, cancelDebounce])

  // Cancel any pending debounced search and reset uncommitted draft on mailbox/folder/account navigation.
  const prevNavRef = useRef({
    activeMailbox,
    activeFolderName,
    activeAccountIds,
    switchingMailbox
  })
  useEffect(() => {
    const prev = prevNavRef.current
    const scopeChanged =
      prev.activeMailbox !== activeMailbox ||
      prev.activeFolderName !== activeFolderName ||
      prev.activeAccountIds !== activeAccountIds
    const startedSwitching = !prev.switchingMailbox && switchingMailbox
    prevNavRef.current = { activeMailbox, activeFolderName, activeAccountIds, switchingMailbox }
    if (!scopeChanged && !startedSwitching) return
    cancelDebounce()
    const liveQuery = useAppStore.getState().searchQuery
    lastDispatchedRef.current = liveQuery
    setDraft(liveQuery)
  }, [activeMailbox, activeFolderName, activeAccountIds, switchingMailbox, cancelDebounce])

  const submitNow = useCallback(() => {
    cancelDebounce()
    const current = draftRef.current
    lastDispatchedRef.current = current
    if (!current.trim()) {
      if (searchQuery) {
        void clearSearch()
      } else {
        void runSearch('', { immediate: true })
      }
      return
    }
    void runSearch(current, { immediate: true })
  }, [cancelDebounce, clearSearch, runSearch, searchQuery])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value
    setDraft(next)
    cancelDebounce()
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      lastDispatchedRef.current = next
      void runSearch(next, { immediate: true })
    }, debounceMs)
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    submitNow()
  }

  const handleClear = () => {
    cancelDebounce()
    lastDispatchedRef.current = ''
    setDraft('')
    void clearSearch()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      submitNow()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancelDebounce()
      if (draftRef.current || searchQuery) {
        lastDispatchedRef.current = ''
        setDraft('')
        void clearSearch()
      }
      e.currentTarget.blur()
    }
  }

  return (
    <form onSubmit={handleSubmit} className={formClassName} style={formStyle}>
      {leftSlot}
      {icon}
      <input
        ref={inputRef}
        value={draft}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={inputClassName}
        style={inputStyle}
      />
      {draft && (
        <button
          type="button"
          onClick={handleClear}
          className={clearButtonClassName}
          style={clearButtonStyle}
          title="Clear search (Esc)"
          aria-label="Clear search"
        >
          <X size={clearIconSize} style={clearIconStyle} />
        </button>
      )}
      {rightSlot}
    </form>
  )
})
