import { describe, expect, it } from 'vitest'
import {
  FOLDER_PANE_WIDTH,
  LIST_PANE_WIDTH_WIDE,
  MIN_LIST_PANE_WIDTH,
  MIN_READER_PANE_WIDTH,
  defaultListPaneWidth,
  listPaneBounds,
  parseSavedListPaneWidth,
  resolveListPaneWidth,
  type ListPaneLayoutInput
} from '../apps/mobile/src/data/paneLayout'
import { layoutModeForWidth } from '../apps/mobile/src/data/folderLogic'

function input(windowWidth: number, overrides: Partial<ListPaneLayoutInput> = {}): ListPaneLayoutInput {
  const layoutMode = layoutModeForWidth(windowWidth)
  return {
    windowWidth,
    layoutMode,
    showFolderPane: layoutMode === 'wide',
    folderPaneWidth: FOLDER_PANE_WIDTH,
    savedWidth: null,
    ...overrides
  }
}

function readerWidth(i: ListPaneLayoutInput): number {
  return i.windowWidth - (i.showFolderPane ? i.folderPaneWidth : 0) - resolveListPaneWidth(i)
}

describe('defaultListPaneWidth', () => {
  it('keeps the existing tablet defaults', () => {
    expect(defaultListPaneWidth('wide', 1280)).toBe(LIST_PANE_WIDTH_WIDE)
    expect(defaultListPaneWidth('medium', 800)).toBe(336)
    expect(defaultListPaneWidth('medium', 700)).toBe(320)
    expect(defaultListPaneWidth('medium', 1020)).toBe(420)
  })

  it('fills the window on a phone', () => {
    expect(defaultListPaneWidth('compact', 412)).toBe(412)
  })
})

describe('resolveListPaneWidth', () => {
  it('uses the default until the divider is dragged', () => {
    expect(resolveListPaneWidth(input(1280))).toBe(LIST_PANE_WIDTH_WIDE)
    expect(resolveListPaneWidth(input(800))).toBe(336)
  })

  it('uses the saved width when it fits', () => {
    expect(resolveListPaneWidth(input(1280, { savedWidth: 500 }))).toBe(500)
    expect(resolveListPaneWidth(input(900, { savedWidth: 300 }))).toBe(300)
  })

  it('never lets the list go below its minimum', () => {
    expect(resolveListPaneWidth(input(1280, { savedWidth: 120 }))).toBe(MIN_LIST_PANE_WIDTH)
  })

  it('never lets the reader go below its minimum', () => {
    const wide = input(1280, { savedWidth: 900 })
    expect(resolveListPaneWidth(wide)).toBe(1280 - FOLDER_PANE_WIDTH - MIN_READER_PANE_WIDTH)
    expect(readerWidth(wide)).toBe(MIN_READER_PANE_WIDTH)
  })

  it('re-clamps a wide saved width after rotating to portrait, and restores it on rotating back', () => {
    const landscape = input(1340, { savedWidth: 640 })
    expect(resolveListPaneWidth(landscape)).toBe(640)
    const portrait = input(800, { savedWidth: 640 })
    expect(portrait.layoutMode).toBe('medium')
    expect(resolveListPaneWidth(portrait)).toBe(800 - MIN_READER_PANE_WIDTH)
    expect(readerWidth(portrait)).toBeGreaterThanOrEqual(MIN_READER_PANE_WIDTH)
    expect(resolveListPaneWidth(input(1340, { savedWidth: 640 }))).toBe(640)
  })

  it('gives the list more room when the folder pane is hidden, and clamps again when it returns', () => {
    const hidden = input(1100, { showFolderPane: false, savedWidth: 700 })
    expect(resolveListPaneWidth(hidden)).toBe(700)
    const shown = input(1100, { showFolderPane: true, savedWidth: 700 })
    expect(resolveListPaneWidth(shown)).toBe(1100 - FOLDER_PANE_WIDTH - MIN_READER_PANE_WIDTH)
    expect(readerWidth(shown)).toBe(MIN_READER_PANE_WIDTH)
  })

  it('keeps both minimums at every tablet width, with any saved width', () => {
    for (let width = 700; width <= 2000; width += 37) {
      for (const savedWidth of [null, 0, 200, 300, 500, 900, 1600]) {
        for (const showFolderPane of [true, false]) {
          const i = input(width, { savedWidth, showFolderPane: showFolderPane && width >= 1024 })
          expect(resolveListPaneWidth(i)).toBeGreaterThanOrEqual(MIN_LIST_PANE_WIDTH)
          expect(readerWidth(i)).toBeGreaterThanOrEqual(MIN_READER_PANE_WIDTH)
        }
      }
    }
  })

  it('ignores a saved width that is not a usable number', () => {
    expect(resolveListPaneWidth(input(1280, { savedWidth: Number.NaN }))).toBe(LIST_PANE_WIDTH_WIDE)
    expect(resolveListPaneWidth(input(1280, { savedWidth: -5 }))).toBe(LIST_PANE_WIDTH_WIDE)
  })
})

describe('listPaneBounds', () => {
  it('subtracts the folder pane only while it is shown', () => {
    expect(listPaneBounds({ windowWidth: 1280, layoutMode: 'wide', showFolderPane: true, folderPaneWidth: 292 })).toEqual({
      min: MIN_LIST_PANE_WIDTH,
      max: 1280 - 292 - MIN_READER_PANE_WIDTH
    })
    expect(listPaneBounds({ windowWidth: 1280, layoutMode: 'wide', showFolderPane: false, folderPaneWidth: 292 })).toEqual({
      min: MIN_LIST_PANE_WIDTH,
      max: 1280 - MIN_READER_PANE_WIDTH
    })
  })

  it('never returns a maximum below the minimum in a window too small for both panes', () => {
    const bounds = listPaneBounds({ windowWidth: 500, layoutMode: 'medium', showFolderPane: false, folderPaneWidth: 292 })
    expect(bounds.max).toBeGreaterThanOrEqual(bounds.min)
  })
})

describe('parseSavedListPaneWidth', () => {
  it('reads a stored width', () => {
    expect(parseSavedListPaneWidth('480')).toBe(480)
    expect(parseSavedListPaneWidth('480.6')).toBe(481)
  })

  it('treats missing or unusable values as no saved width', () => {
    expect(parseSavedListPaneWidth(null)).toBeNull()
    expect(parseSavedListPaneWidth('')).toBeNull()
    expect(parseSavedListPaneWidth('wide')).toBeNull()
    expect(parseSavedListPaneWidth('12')).toBeNull()
    expect(parseSavedListPaneWidth('99999')).toBeNull()
  })
})
