import { useEffect } from 'react'
import { useAppStore } from '../store/useAppStore'
import { isMac } from '../utils/platform'
import { hasBlockingOverlay, isEditableKeyboardTarget } from '../utils/shortcuts'

/**
 * Handles Ctrl+A (Windows/Linux) / Cmd+A (macOS) to select all visible threads
 * in the active mail list without intercepting editable controls, blocking overlays,
 * or text selection inside the reading pane.
 */
export function useSelectAllVisibleThreads(
  visibleThreadIds: string[],
  options?: { disabled?: boolean }
): void {
  const disabled = Boolean(options?.disabled)

  useEffect(() => {
    if (disabled) return
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey
      const otherMod = isMac ? e.ctrlKey : e.metaKey
      if (!mod || otherMod || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'a') return

      const state = useAppStore.getState()
      if (state.activeView !== 'mail' || state.activeMailbox === 'scheduled') return
      if (
        hasBlockingOverlay({
          composerOpen: state.composer.open,
          composerMinimized: state.composer.minimized,
          confirmDialog: state.confirmDialog,
          commandPaletteOpen: state.commandPaletteOpen,
          shortcutHelpOpen: state.shortcutHelpOpen,
          settingsOpen: state.settingsOpen,
          moveToPopoverOpen: Boolean(state.moveToPopover?.open)
        })
      ) {
        return
      }

      if (isEditableKeyboardTarget(e.target)) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('[data-reading-pane="true"]')) return

      if (visibleThreadIds.length === 0) return
      e.preventDefault()
      state.setCheckedThreads(visibleThreadIds)
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [disabled, visibleThreadIds])
}
