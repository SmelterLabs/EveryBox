export const isMac =
  typeof navigator !== 'undefined' &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

export const isLinux =
  typeof navigator !== 'undefined' && /linux|x11/i.test(navigator.platform || navigator.userAgent)

export const osName = isMac ? 'macOS' : isLinux ? 'Linux' : 'Windows'

/** Classic Outlook is a Windows program, so there is nothing to connect to elsewhere. */
export const hasClassicOutlook = !isMac && !isLinux

export const modKeyPrefix = isMac ? '⌘' : 'Ctrl+'
