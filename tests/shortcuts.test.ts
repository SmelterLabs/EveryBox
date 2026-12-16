import { describe, expect, it } from 'vitest'
import {
  COMPOSER_SNIPPET_SHORTCUT,
  SHORTCUT_DEFINITIONS,
  eventToCombo,
  formatComboForDisplay,
  getEffectiveShortcut,
  hasBlockingOverlay,
  isEditableKeyboardTarget,
  matchesCombo,
  matchesShortcutAction
} from '../src/renderer/src/utils/shortcuts'
import { buildShortcutHelpGroups } from '../src/renderer/src/components/ShortcutHelpModal'
import type { ShortcutActionId } from '../src/shared/types'

function keyEvent(overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides
  } as KeyboardEvent
}

describe('permanentDelete keyboard shortcut', () => {
  it('registers permanentDelete with Shift+Delete default on Windows', () => {
    const def = SHORTCUT_DEFINITIONS.find((d) => d.id === 'permanentDelete')
    expect(def).toBeDefined()
    expect(def?.defaultWin).toBe('Shift+Delete')
    expect(def?.defaultMac).toBe('Shift+Backspace')
  })

  it('matches Shift+Delete only for permanentDelete and Delete only for delete', () => {
    const shiftDel = keyEvent({ key: 'Delete', shiftKey: true })
    const plainDel = keyEvent({ key: 'Delete', shiftKey: false })

    expect(matchesCombo(shiftDel, 'Shift+Delete')).toBe(true)
    expect(matchesCombo(shiftDel, 'Delete')).toBe(false)

    expect(matchesCombo(plainDel, 'Delete')).toBe(true)
    expect(matchesCombo(plainDel, 'Shift+Delete')).toBe(false)
  })

  it('records and formats Shift+Delete cleanly', () => {
    const shiftDel = keyEvent({ key: 'Delete', shiftKey: true })
    expect(eventToCombo(shiftDel)).toBe('Shift+Delete')
    expect(formatComboForDisplay('Shift+Delete')).toMatch(/Shift\+Del|⇧⌦/)
  })

  it('honors custom user overrides for permanentDelete', () => {
    expect(getEffectiveShortcut('permanentDelete', { permanentDelete: 'Mod+Shift+Delete' })).toBe(
      'Mod+Shift+Delete'
    )
  })
})

describe('unified shortcut map and gating helpers', () => {
  it('blocks background shortcuts for every modal/overlay state except minimized composer', () => {
    expect(hasBlockingOverlay({})).toBe(false)
    expect(hasBlockingOverlay({ composerOpen: true, composerMinimized: true })).toBe(false)

    expect(hasBlockingOverlay({ composerOpen: true, composerMinimized: false })).toBe(true)
    expect(hasBlockingOverlay({ confirmDialog: { title: 'Confirm' } })).toBe(true)
    expect(hasBlockingOverlay({ commandPaletteOpen: true })).toBe(true)
    expect(hasBlockingOverlay({ shortcutHelpOpen: true })).toBe(true)
    expect(hasBlockingOverlay({ settingsOpen: true })).toBe(true)
    expect(hasBlockingOverlay({ moveToPopoverOpen: true })).toBe(true)
  })

  it('detects editable targets including contenteditable and role=textbox', () => {
    expect(isEditableKeyboardTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true)
    expect(
      isEditableKeyboardTarget({
        tagName: 'SPAN',
        isContentEditable: false,
        closest: () => ({})
      } as unknown as EventTarget)
    ).toBe(true)
    expect(
      isEditableKeyboardTarget({
        tagName: 'BUTTON',
        isContentEditable: false,
        closest: () => null
      } as unknown as EventTarget)
    ).toBe(false)
  })

  it('supports clean single-key defaults and modifier aliases outside inputs', () => {
    expect(matchesShortcutAction(keyEvent({ key: 'r' }), 'reply')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'r', ctrlKey: true }), 'reply')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'a' }), 'replyAll')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'f' }), 'forward')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'u' }), 'toggleRead')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'e' }), 'archive')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'h' }), 'snooze')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 's' }), 'star')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'c' }), 'compose')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'j' }), 'nextThread')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'ArrowDown' }), 'nextThread')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'k' }), 'prevThread')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'ArrowUp' }), 'prevThread')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: '/' }), 'search')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: '/', shiftKey: true }), 'search')).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: '?', shiftKey: true }), 'search')).toBe(false)
    expect(matchesShortcutAction(keyEvent({ key: 'f', ctrlKey: true }), 'search')).toBe(true)
  })

  it('supports excluding aliases when primary-only matching is required', () => {
    expect(matchesShortcutAction(keyEvent({ key: 'j' }), 'nextThread', undefined, { includeAliases: false })).toBe(true)
    expect(
      matchesShortcutAction(keyEvent({ key: 'ArrowDown' }), 'nextThread', undefined, { includeAliases: false })
    ).toBe(false)
    expect(matchesShortcutAction(keyEvent({ key: 'k' }), 'prevThread', undefined, { includeAliases: false })).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'ArrowUp' }), 'prevThread', undefined, { includeAliases: false })).toBe(
      false
    )
    expect(
      matchesShortcutAction(keyEvent({ key: 'n' }), 'nextThread', { nextThread: 'N' }, { includeAliases: false })
    ).toBe(true)
  })

  it('prevents Mod+F and single-key shortcuts from hijacking inputs', () => {
    expect(matchesShortcutAction(keyEvent({ key: 'f', ctrlKey: true }), 'search', undefined, { inInput: true })).toBe(
      false
    )
    expect(matchesShortcutAction(keyEvent({ key: 'c' }), 'compose', undefined, { inInput: true })).toBe(false)
    expect(matchesShortcutAction(keyEvent({ key: 'n', ctrlKey: true }), 'compose', undefined, { inInput: true })).toBe(
      true
    )
    expect(
      matchesShortcutAction(keyEvent({ key: 'k', ctrlKey: true }), 'commandPalette', undefined, { inInput: true })
    ).toBe(true)
  })

  it('honors user overrides exclusively when customized', () => {
    const overrides = { reply: 'Shift+R' }
    expect(matchesShortcutAction(keyEvent({ key: 'R', shiftKey: true }), 'reply', overrides)).toBe(true)
    expect(matchesShortcutAction(keyEvent({ key: 'r' }), 'reply', overrides)).toBe(false)
    expect(matchesShortcutAction(keyEvent({ key: 'r', ctrlKey: true }), 'reply', overrides)).toBe(false)
  })

  it('suppresses implicit aliases on other actions when claimed by a user custom override', () => {
    const overrides = { inboxHome: 'Mod+R' }
    // Ctrl+R is claimed by inboxHome, so reply's legacy Mod+R alias must not intercept it
    expect(matchesShortcutAction(keyEvent({ key: 'r', ctrlKey: true }), 'reply', overrides)).toBe(false)
    expect(matchesShortcutAction(keyEvent({ key: 'r', ctrlKey: true }), 'inboxHome', overrides)).toBe(true)
    // Reply's primary key 'R' still works
    expect(matchesShortcutAction(keyEvent({ key: 'r' }), 'reply', overrides)).toBe(true)
  })

  it('replaces Alt+Ctrl+S with a conflict-free Composer snippet shortcut', () => {
    expect(COMPOSER_SNIPPET_SHORTCUT).toBe('Mod+Shift+S')
    expect(COMPOSER_SNIPPET_SHORTCUT.includes('Alt')).toBe(false)
    expect(matchesCombo(keyEvent({ key: 'S', ctrlKey: true, shiftKey: true }), COMPOSER_SNIPPET_SHORTCUT)).toBe(true)
    expect(matchesCombo(keyEvent({ key: 's', ctrlKey: true, altKey: true }), COMPOSER_SNIPPET_SHORTCUT)).toBe(false)
  })

  it('surfaces all 18 shortcuts including inboxHome and honors all 18 overrides in ShortcutHelpModal', () => {
    const defaultGroups = buildShortcutHelpGroups()
    const defaultKeysText = defaultGroups
      .flatMap((g) => g.items)
      .map((i) => `${i.desc}: ${i.keys}`)
      .join('\n')

    expect(defaultKeysText).toContain('Back to Inbox Home')
    expect(defaultKeysText).toMatch(/Alt\+Home|⌘⇧H/)
    expect(defaultKeysText).toContain('Open Settings')
    expect(defaultKeysText).not.toContain('Alt+Ctrl+S')
    expect(defaultKeysText).toMatch(/Ctrl\+Shift\+S|⌘⇧S/)

    const customOverrides: Record<ShortcutActionId, string> = {
      delete: 'F1',
      permanentDelete: 'F2',
      archive: 'F3',
      compose: 'F4',
      send: 'F5',
      reply: 'F6',
      replyAll: 'F7',
      forward: 'F8',
      star: 'F9',
      toggleRead: 'F10',
      snooze: 'F11',
      undo: 'F12',
      nextThread: 'Mod+Alt+1',
      prevThread: 'Mod+Alt+2',
      inboxHome: 'Mod+Alt+3',
      search: 'Mod+Alt+4',
      commandPalette: 'Mod+Alt+5',
      settings: 'Mod+Alt+6'
    }

    const customGroups = buildShortcutHelpGroups(customOverrides)
    const customKeysText = customGroups
      .flatMap((g) => g.items)
      .map((i) => i.keys)
      .join(' ')

    for (const id of Object.keys(customOverrides) as ShortcutActionId[]) {
      const formatted = formatComboForDisplay(customOverrides[id])
      expect(customKeysText).toContain(formatted)
    }
  })
})
