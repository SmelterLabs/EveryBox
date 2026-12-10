export interface WindowVisibilityLike {
  isDestroyed(): boolean
  isMinimized(): boolean
  isVisible(): boolean
}

/**
 * Tracks whether a data update was broadcast while the main window was minimized or hidden
 * so restoring/showing/focusing the window triggers a single catch-up refresh only when
 * needed, avoiding redundant fetches or flicker when nothing changed while hidden.
 */
export class WindowRefreshTracker {
  private pendingCatchUp = false

  recordBroadcast(win: WindowVisibilityLike | null): void {
    if (!win || win.isDestroyed()) return
    this.pendingCatchUp = win.isMinimized() || !win.isVisible()
  }

  consumeCatchUp(win: WindowVisibilityLike | null): boolean {
    if (!this.pendingCatchUp) return false
    if (!win || win.isDestroyed() || win.isMinimized() || !win.isVisible()) return false
    this.pendingCatchUp = false
    return true
  }

  hasPendingCatchUp(): boolean {
    return this.pendingCatchUp
  }

  reset(): void {
    this.pendingCatchUp = false
  }
}
