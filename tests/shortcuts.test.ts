import { describe, expect, it } from 'vitest'
import {
  SHORTCUT_DEFINITIONS,
  eventToCombo,
  formatComboForDisplay,
  getEffectiveShortcut,
  matchesCombo
} from '../src/renderer/src/utils/shortcuts'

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
