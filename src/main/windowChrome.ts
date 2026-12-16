import type { AppSettings } from '../shared/types'

export type WindowChromeSettings = Pick<AppSettings, 'theme' | 'uiTheme'>

const DARK_THEMES = new Set<AppSettings['theme']>(['dark', 'black', 'graphite'])

export function isDarkTheme(theme: AppSettings['theme'] | undefined): boolean {
  return DARK_THEMES.has(theme || 'dark')
}

export function getShellTitleBarHeight(uiTheme: AppSettings['uiTheme'] | undefined): number {
  if (uiTheme === 'outlook-classic') return 36
  if (uiTheme === 'gmail') return 56
  return 48
}

export function getWindowBackgroundColor(settings: WindowChromeSettings): string {
  const isDark = isDarkTheme(settings.theme)
  const uiTheme = settings.uiTheme || 'everybox'

  if (uiTheme === 'outlook-classic') {
    return isDark ? '#1f1f1f' : '#ffffff'
  }
  if (uiTheme === 'gmail') {
    return isDark ? '#1e1f20' : '#ffffff'
  }

  if (settings.theme === 'black') return '#000000'
  if (settings.theme === 'graphite') return '#14181f'
  if (settings.theme === 'dark') return '#11151d'
  if (settings.theme === 'paper') return '#f0eee9'
  return '#f4f6fa'
}

export function getTitleBarOverlayOptions(
  settings: WindowChromeSettings,
  heightOverride?: number
): { color: string; symbolColor: string; height: number } {
  const isDark = isDarkTheme(settings.theme)
  const uiTheme = settings.uiTheme || 'everybox'
  const height = heightOverride ?? getShellTitleBarHeight(uiTheme)

  if (uiTheme === 'outlook-classic') {
    return {
      color: isDark ? '#1F1F1F' : '#0F6CBD',
      symbolColor: '#ffffff',
      height
    }
  }

  if (uiTheme === 'gmail') {
    return {
      color: isDark ? '#111111' : '#F6F8FC',
      symbolColor: isDark ? '#e3e3e3' : '#444746',
      height
    }
  }

  return {
    color:
      settings.theme === 'black'
        ? '#000000'
        : settings.theme === 'graphite'
          ? '#14181f'
          : isDark
            ? '#11151d'
            : settings.theme === 'paper'
              ? '#f0eee9'
              : '#f4f6fa',
    symbolColor: isDark ? '#9aa7bc' : '#4a5568',
    height
  }
}

export function buildRendererQueryParams(
  settings: WindowChromeSettings,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    theme: settings.theme || 'dark',
    uiTheme: settings.uiTheme || 'everybox',
    ...(extra || {})
  }
}

export function appendQueryParamsToUrl(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl)
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}
