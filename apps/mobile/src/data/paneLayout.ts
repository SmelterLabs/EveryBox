import type { LayoutMode } from './folderLogic'

/** Width of the persistent folder pane on the widest layout */
export const FOLDER_PANE_WIDTH = 292
/** Default thread list width on the widest layout (folder pane, list and reader side by side) */
export const LIST_PANE_WIDTH_WIDE = 392
/** The thread list never gets narrower than this, so sender, subject and date stay readable */
export const MIN_LIST_PANE_WIDTH = 260
/** The reader never gets narrower than this, so a message stays readable beside the list */
export const MIN_READER_PANE_WIDTH = 340

export interface ListPaneLayoutInput {
  windowWidth: number
  layoutMode: LayoutMode
  /** True when the persistent folder pane is on screen (wide layout, not hidden) */
  showFolderPane: boolean
  folderPaneWidth: number
  /** The width the person last dragged the divider to, or null for the default */
  savedWidth: number | null
}

export interface ListPaneBounds {
  min: number
  max: number
}

/** The list width a layout uses until the person drags the divider */
export function defaultListPaneWidth(layoutMode: LayoutMode, windowWidth: number): number {
  if (layoutMode === 'compact') return Math.round(windowWidth)
  if (layoutMode === 'wide') return LIST_PANE_WIDTH_WIDE
  return Math.round(Math.max(320, Math.min(420, windowWidth * 0.42)))
}

/**
 * How narrow and how wide the list may be in the space beside the folder pane. Both panes keep
 * their minimum; when the window is too small for both (it never is at the tablet breakpoints)
 * the list keeps its minimum and the bounds collapse to one value.
 */
export function listPaneBounds(input: Omit<ListPaneLayoutInput, 'savedWidth'>): ListPaneBounds {
  const folder = input.showFolderPane ? Math.max(0, input.folderPaneWidth) : 0
  const available = Math.max(0, input.windowWidth - folder)
  const min = MIN_LIST_PANE_WIDTH
  const max = Math.max(min, Math.floor(available - MIN_READER_PANE_WIDTH))
  return { min, max }
}

export function clampWidth(width: number, bounds: ListPaneBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, width))
}

/**
 * The list width to draw now: the saved width (or the layout's default) held inside the current
 * bounds. The saved value itself is left alone, so rotating back or showing the folder pane again
 * returns to the width the person chose.
 */
export function resolveListPaneWidth(input: ListPaneLayoutInput): number {
  const saved = input.savedWidth
  const wanted =
    saved !== null && Number.isFinite(saved) && saved > 0
      ? saved
      : defaultListPaneWidth(input.layoutMode, input.windowWidth)
  return Math.round(clampWidth(wanted, listPaneBounds(input)))
}

/** Reads a stored list width; anything that is not a positive whole-ish number means "no saved width" */
export function parseSavedListPaneWidth(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value < MIN_LIST_PANE_WIDTH || value > 4000) return null
  return Math.round(value)
}
