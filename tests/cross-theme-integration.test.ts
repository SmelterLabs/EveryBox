import { readdirSync, readFileSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { describe, expect, it } from 'vitest'
import {
  getShellTitleBarHeight,
  getTitleBarOverlayOptions,
  getWindowBackgroundColor
} from '../src/main/windowChrome'
import { getContrastRatio, getRelativeLuminance } from '../src/renderer/src/components/AccountIcon'
import type { AppSettings, UIThemeId } from '../src/shared/types'

const REPO_ROOT = resolve(__dirname, '..')

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
}

function listSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      results.push(...listSourceFiles(full))
    } else if (/\.(ts|tsx|css|html)$/.test(entry)) {
      results.push(full)
    }
  }
  return results
}

function extractCssBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css)
  if (!match) throw new Error(`Missing CSS block for ${headerPattern}`)
  return match[1]
}

function extractCssVar(block: string, varName: string): string {
  const match = new RegExp(`${varName}\\s*:\\s*([^;]+);`).exec(block)
  if (!match) throw new Error(`Missing CSS variable ${varName}`)
  return match[1].trim()
}

describe('Cross-theme & cross-shell integration guarantees', () => {
  const ALL_PALETTES: AppSettings['theme'][] = ['dark', 'black', 'graphite', 'light', 'paper']
  const ALL_SHELLS: UIThemeId[] = ['everybox', 'outlook-classic', 'gmail']

  it('aligns Windows titleBarOverlay.height with exact px header heights across all 3 shells and popout windows', () => {
    const appTsx = readRepoFile('src/renderer/src/App.tsx')
    const outlookTsx = readRepoFile('src/renderer/src/components/themes/OutlookClassicShell.tsx')
    const gmailTsx = readRepoFile('src/renderer/src/components/themes/GmailShell.tsx')
    const popoutTsx = readRepoFile('src/renderer/src/components/PopoutThreadWindow.tsx')
    const mainTs = readRepoFile('src/main/index.ts')

    expect(getShellTitleBarHeight('everybox')).toBe(48)
    expect(getShellTitleBarHeight('outlook-classic')).toBe(36)
    expect(getShellTitleBarHeight('gmail')).toBe(56)

    // Root html uses 13.5px font-size, so titlebars must use exact px classes (not rem-based h-9 / h-12 / h-14)
    expect(appTsx).toContain('app-titlebar-right-inset')
    expect(appTsx).toContain('h-[48px]')
    expect(outlookTsx).toContain('app-titlebar-right-inset flex h-[36px]')
    expect(gmailTsx).toContain('app-titlebar-right-inset flex h-[56px]')
    expect(popoutTsx).toContain('app-titlebar-right-inset flex h-[36px]')

    // Main process must preserve 36px height for popout thread windows both on creation and settings updates
    expect(mainTs).toContain('applyTitleBarOverlayToWindow(win, settings, 36)')
  })

  it('resolves consistent non-empty background and titlebar overlay colors for every palette × shell combination', () => {
    for (const uiTheme of ALL_SHELLS) {
      for (const theme of ALL_PALETTES) {
        const bg = getWindowBackgroundColor({ theme, uiTheme })
        const overlay = getTitleBarOverlayOptions({ theme, uiTheme })
        expect(bg).toMatch(/^#[0-9a-fA-F]{6}$/)
        expect(overlay.color).toMatch(/^#[0-9a-fA-F]{6}$/)
        expect(overlay.symbolColor).toMatch(/^#[0-9a-fA-F]{6}$/)
        expect(overlay.height).toBe(getShellTitleBarHeight(uiTheme))

        // Caption symbols must have >= 3:1 contrast against the titlebar overlay background
        const symLum = getRelativeLuminance(overlay.symbolColor)!
        const bgLum = getRelativeLuminance(overlay.color)!
        expect(getContrastRatio(symLum, bgLum)).toBeGreaterThanOrEqual(3.0)
      }
    }
  })

  it('meets WCAG AA contrast for text and semantic tokens across all 5 palettes and shell overrides', () => {
    const css = readRepoFile('src/renderer/src/styles/themes.css')

    const blocks: { name: string; pattern: RegExp }[] = [
      { name: 'dark', pattern: /:root,\s*\[data-theme="dark"\]\s*\{([^}]*)\}/m },
      { name: 'black', pattern: /\[data-theme="black"\]\s*\{([^}]*)\}/m },
      { name: 'graphite', pattern: /\[data-theme="graphite"\]\s*\{([^}]*)\}/m },
      { name: 'light', pattern: /\[data-theme="light"\]\s*\{([^}]*)\}/m },
      { name: 'paper', pattern: /\[data-theme="paper"\]\s*\{([^}]*)\}/m },
      {
        name: 'outlook-classic-light',
        pattern: /\[data-ui-theme="outlook-classic"\]\[data-theme="light"\],\s*\[data-ui-theme="outlook-classic"\]\[data-theme="paper"\]\s*\{([^}]*)\}/m
      },
      {
        name: 'outlook-classic-dark',
        pattern: /\[data-ui-theme="outlook-classic"\]\[data-theme="dark"\],\s*\[data-ui-theme="outlook-classic"\]\[data-theme="black"\],\s*\[data-ui-theme="outlook-classic"\]\[data-theme="graphite"\]\s*\{([^}]*)\}/m
      },
      {
        name: 'gmail-light',
        pattern: /\[data-ui-theme="gmail"\]\[data-theme="light"\],\s*\[data-ui-theme="gmail"\]\[data-theme="paper"\]\s*\{([^}]*)\}/m
      },
      {
        name: 'gmail-dark',
        pattern: /\[data-ui-theme="gmail"\]\[data-theme="dark"\],\s*\[data-ui-theme="gmail"\]\[data-theme="black"\],\s*\[data-ui-theme="gmail"\]\[data-theme="graphite"\]\s*\{([^}]*)\}/m
      }
    ]

    const requiredTokens = [
      '--bg-sidebar',
      '--bg-list',
      '--bg-main',
      '--bg-elevated',
      '--bg-hover',
      '--bg-selected',
      '--text-primary',
      '--text-secondary',
      '--text-muted',
      '--accent',
      '--accent-btn',
      '--accent-soft',
      '--accent-text',
      '--danger',
      '--danger-soft',
      '--warning',
      '--warning-soft',
      '--star',
      '--success',
      '--success-soft'
    ]

    for (const { name, pattern } of blocks) {
      const block = extractCssBlock(css, pattern)
      for (const token of requiredTokens) {
        expect(extractCssVar(block, token), `${name} missing ${token}`).toBeTruthy()
      }

      const mainLum = getRelativeLuminance(extractCssVar(block, '--bg-main'))!
      const primaryLum = getRelativeLuminance(extractCssVar(block, '--text-primary'))!
      const secondaryLum = getRelativeLuminance(extractCssVar(block, '--text-secondary'))!
      const mutedLum = getRelativeLuminance(extractCssVar(block, '--text-muted'))!
      const warningLum = getRelativeLuminance(extractCssVar(block, '--warning'))!
      const successLum = getRelativeLuminance(extractCssVar(block, '--success'))!
      const accentTextLum = getRelativeLuminance(extractCssVar(block, '--accent-text'))!

      expect(getContrastRatio(primaryLum, mainLum), `${name} --text-primary`).toBeGreaterThanOrEqual(7.0)
      expect(getContrastRatio(secondaryLum, mainLum), `${name} --text-secondary`).toBeGreaterThanOrEqual(4.5)
      expect(getContrastRatio(mutedLum, mainLum), `${name} --text-muted`).toBeGreaterThanOrEqual(4.5)
      expect(getContrastRatio(warningLum, mainLum), `${name} --warning`).toBeGreaterThanOrEqual(4.5)
      expect(getContrastRatio(successLum, mainLum), `${name} --success`).toBeGreaterThanOrEqual(4.5)
      expect(getContrastRatio(accentTextLum, mainLum), `${name} --accent-text`).toBeGreaterThanOrEqual(4.5)

      // Starred icons must remain gold (never dark brown #92400e from --warning in light palettes)
      const starColor = extractCssVar(block, '--star').toLowerCase()
      expect(starColor === '#f5b841' || starColor === '#e5a424', `${name} --star should be gold`).toBe(true)
    }
  })

  it('uses dedicated gold --star token for Star icons rather than dark-brown --warning', () => {
    const threadList = readRepoFile('src/renderer/src/components/ThreadList.tsx')
    const threadReader = readRepoFile('src/renderer/src/components/ThreadReader.tsx')
    expect(threadList).toContain("var(--star, #f5b841)")
    expect(threadReader).toContain("var(--star, #f5b841)")
    expect(threadList).not.toMatch(/<Star[\s\S]{0,200}var\(--warning/)
    expect(threadReader).not.toMatch(/<Star[\s\S]{0,200}var\(--warning/)
  })

  it('contains zero stale bg-white/10, raw sparkles emoji, or hardcoded #d99a1e amber across src/', () => {
    const files = listSourceFiles(resolve(REPO_ROOT, 'src'))
    expect(files.length).toBeGreaterThan(20)

    const violations: string[] = []
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      if (content.includes('bg-white/10')) {
        violations.push(`bg-white/10 in ${file}`)
      }
      if (content.includes('\u2728')) {
        violations.push(`raw sparkles emoji in ${file}`)
      }
      if (/#d99a1e/i.test(content)) {
        violations.push(`hardcoded #d99a1e in ${file}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('uses semantic --warning / --warning-soft tokens instead of hardcoded #e5a424 in calendar, autopilot, and folder warnings', () => {
    const checkedFiles = [
      'src/renderer/src/components/CalendarView.tsx',
      'src/renderer/src/components/calendar/EventDetailModal.tsx',
      'src/renderer/src/components/calendar/EventDetailPane.tsx',
      'src/renderer/src/components/calendar/EventEditorModal.tsx',
      'src/renderer/src/components/AutopilotView.tsx',
      'src/renderer/src/components/FolderModals.tsx'
    ]
    for (const relPath of checkedFiles) {
      const src = readRepoFile(relPath)
      expect(src, `${relPath} should use var(--warning)`).toContain('var(--warning)')
      expect(src, `${relPath} should use var(--warning-soft)`).toContain('var(--warning-soft)')
      expect(src, `${relPath} should not hardcode #e5a424 on warning text/banners`).not.toMatch(
        /AlertTriangle[^>]*#e5a424|Lock[^>]*#e5a424|rgba\(245,\s*184,\s*65,\s*0\.1[046]\)/i
      )
    }
  })
})
