import type { ShortcutActionId } from '../../../shared/types'
import { isMac } from './platform'

export interface ShortcutDefinition {
  id: ShortcutActionId
  label: string
  category: 'Mail Actions' | 'Navigation' | 'App & Search'
  defaultWin: string
  defaultMac: string
  aliases?: string[]
  allowInInput?: boolean
}

export interface BlockingOverlayState {
  composerOpen?: boolean
  composerMinimized?: boolean
  confirmDialog?: unknown
  commandPaletteOpen?: boolean
  shortcutHelpOpen?: boolean
  settingsOpen?: boolean
  moveToPopoverOpen?: boolean
}

/** Conflict-free Composer snippet shortcut (replaces Alt+Ctrl+S which collides with AltGr / dictation). */
export const COMPOSER_SNIPPET_SHORTCUT = 'Mod+Shift+S'
/** Conflict-free Composer share-availability shortcut. */
export const COMPOSER_AVAILABILITY_SHORTCUT = 'Mod+Shift+T'

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  {
    id: 'delete',
    label: 'Delete email(s)',
    category: 'Mail Actions',
    defaultWin: 'Delete',
    defaultMac: 'Backspace'
  },
  {
    id: 'permanentDelete',
    label: 'Permanently delete email(s) (Gmail: move to Trash)',
    category: 'Mail Actions',
    defaultWin: 'Shift+Delete',
    defaultMac: 'Shift+Backspace'
  },
  {
    id: 'archive',
    label: 'Archive email(s)',
    category: 'Mail Actions',
    defaultWin: 'E',
    defaultMac: 'E'
  },
  {
    id: 'compose',
    label: 'New message',
    category: 'Mail Actions',
    defaultWin: 'C',
    defaultMac: 'C',
    aliases: ['Mod+N'],
    allowInInput: true
  },
  {
    id: 'send',
    label: 'Send message',
    category: 'Mail Actions',
    defaultWin: 'Mod+Enter',
    defaultMac: 'Mod+Enter',
    allowInInput: true
  },
  {
    id: 'reply',
    label: 'Reply',
    category: 'Mail Actions',
    defaultWin: 'R',
    defaultMac: 'R',
    aliases: ['Mod+R']
  },
  {
    id: 'replyAll',
    label: 'Reply all',
    category: 'Mail Actions',
    defaultWin: 'A',
    defaultMac: 'A',
    aliases: ['Mod+Shift+R']
  },
  {
    id: 'forward',
    label: 'Forward',
    category: 'Mail Actions',
    defaultWin: 'F',
    defaultMac: 'F',
    aliases: ['Mod+Shift+F']
  },
  {
    id: 'star',
    label: 'Star / Unstar',
    category: 'Mail Actions',
    defaultWin: 'S',
    defaultMac: 'S'
  },
  {
    id: 'toggleRead',
    label: 'Mark read / unread',
    category: 'Mail Actions',
    defaultWin: 'U',
    defaultMac: 'U',
    aliases: ['Mod+U']
  },
  {
    id: 'snooze',
    label: 'Snooze until tomorrow',
    category: 'Mail Actions',
    defaultWin: 'H',
    defaultMac: 'H'
  },
  {
    id: 'undo',
    label: 'Undo last delete / send / archive',
    category: 'Mail Actions',
    defaultWin: 'Mod+Z',
    defaultMac: 'Mod+Z'
  },
  {
    id: 'nextThread',
    label: 'Next email',
    category: 'Navigation',
    defaultWin: 'J',
    defaultMac: 'J',
    aliases: ['ArrowDown']
  },
  {
    id: 'prevThread',
    label: 'Previous email',
    category: 'Navigation',
    defaultWin: 'K',
    defaultMac: 'K',
    aliases: ['ArrowUp']
  },
  {
    id: 'inboxHome',
    label: 'Back to Inbox Home',
    category: 'Navigation',
    defaultWin: 'Alt+Home',
    defaultMac: 'Mod+Shift+H'
  },
  {
    id: 'search',
    label: 'Focus universal search',
    category: 'App & Search',
    defaultWin: 'Mod+F',
    defaultMac: 'Mod+F',
    aliases: ['/']
  },
  {
    id: 'commandPalette',
    label: 'Command Palette',
    category: 'App & Search',
    defaultWin: 'Mod+K',
    defaultMac: 'Mod+K',
    allowInInput: true
  },
  {
    id: 'settings',
    label: 'Open Settings',
    category: 'App & Search',
    defaultWin: 'Mod+,',
    defaultMac: 'Mod+,',
    allowInInput: true
  }
]

const DEF_BY_ID = new Map(SHORTCUT_DEFINITIONS.map((d) => [d.id, d]))

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.closest === 'function' && Boolean(el.closest('[contenteditable="true"], [role="textbox"]'))) {
    return true
  }
  return false
}

export function hasBlockingOverlay(state: BlockingOverlayState): boolean {
  return Boolean(
    (state.composerOpen && !state.composerMinimized) ||
      state.confirmDialog ||
      state.commandPaletteOpen ||
      state.shortcutHelpOpen ||
      state.settingsOpen ||
      state.moveToPopoverOpen
  )
}

export function hasModifierKey(combo: string): boolean {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  return parts.includes('Mod') || parts.includes('Alt')
}

export function getDefaultShortcut(id: ShortcutActionId): string {
  const def = DEF_BY_ID.get(id)
  if (!def) return ''
  return isMac ? def.defaultMac : def.defaultWin
}

export function getEffectiveShortcut(
  id: ShortcutActionId,
  overrides?: Partial<Record<ShortcutActionId, string>>
): string {
  const custom = overrides?.[id]?.trim()
  return custom || getDefaultShortcut(id)
}

function normalizeComboKey(combo: string): string {
  return combo
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .join('+')
}

export function getShortcutCombos(
  id: ShortcutActionId,
  overrides?: Partial<Record<ShortcutActionId, string>>
): string[] {
  const custom = overrides?.[id]?.trim()
  if (custom) return [custom]
  const def = DEF_BY_ID.get(id)
  if (!def) return []
  const primary = isMac ? def.defaultMac : def.defaultWin
  const aliases = def.aliases || []
  if (!overrides || aliases.length === 0) {
    return [primary, ...aliases]
  }
  const claimedByOverrides = new Set(
    Object.entries(overrides)
      .filter(([otherId, combo]) => otherId !== id && Boolean(combo?.trim()))
      .map(([, combo]) => normalizeComboKey(combo!))
  )
  const filteredAliases = aliases.filter((alias) => !claimedByOverrides.has(normalizeComboKey(alias)))
  return [primary, ...filteredAliases]
}

export function matchesShortcutAction(
  e: KeyboardEvent,
  id: ShortcutActionId,
  overrides?: Partial<Record<ShortcutActionId, string>>,
  options?: { inInput?: boolean; includeAliases?: boolean }
): boolean {
  const def = DEF_BY_ID.get(id)
  if (!def) return false
  const combos =
    options?.includeAliases === false
      ? [getEffectiveShortcut(id, overrides)].filter(Boolean)
      : getShortcutCombos(id, overrides)
  const inInput = Boolean(options?.inInput)
  return combos.some((combo) => {
    if (inInput && (!def.allowInInput || !hasModifierKey(combo))) return false
    return matchesCombo(e, combo)
  })
}

function normalizeKeyName(key: string): string | null {
  if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') return null
  if (key === ' ') return 'Space'
  if (key.length === 1) return key.toUpperCase()
  return key
}

export function eventToCombo(e: KeyboardEvent): string | null {
  const key = normalizeKeyName(e.key)
  if (!key) return null
  const parts: string[] = []
  const mod = isMac ? e.metaKey : e.ctrlKey
  if (mod) parts.push('Mod')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey && key !== 'Shift') parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

export function matchesCombo(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return false

  const targetKey = parts[parts.length - 1]
  const needMod = parts.includes('Mod')
  const needAlt = parts.includes('Alt')
  const needShift = parts.includes('Shift')

  const hasMod = isMac ? e.metaKey : e.ctrlKey
  const hasOtherMod = isMac ? e.ctrlKey : e.metaKey
  if (hasOtherMod) return false
  if (hasMod !== needMod) return false
  if (e.altKey !== needAlt) return false
  const isSinglePunctuation = targetKey.length === 1 && !/[a-z0-9]/i.test(targetKey)
  if (isSinglePunctuation) {
    if (needShift && !e.shiftKey) return false
  } else if (e.shiftKey !== needShift) {
    return false
  }

  const pressed = normalizeKeyName(e.key)
  if (!pressed) return false
  return pressed.toLowerCase() === targetKey.toLowerCase()
}

export function formatComboForDisplay(combo: string): string {
  if (!combo) return 'Unassigned'
  const parts = combo.split('+')
  const mapped = parts.map((p) => {
    if (p === 'Mod') return isMac ? '⌘' : 'Ctrl'
    if (p === 'Alt') return isMac ? '⌥' : 'Alt'
    if (p === 'Shift') return isMac ? '⇧' : 'Shift'
    if (p === 'Delete') return isMac ? '⌦' : 'Del'
    if (p === 'Backspace') return isMac ? '⌫' : 'Backspace'
    if (p === 'ArrowDown') return '↓'
    if (p === 'ArrowUp') return '↑'
    if (p === 'ArrowLeft') return '←'
    if (p === 'ArrowRight') return '→'
    return p
  })
  return isMac ? mapped.join('') : mapped.join('+')
}
