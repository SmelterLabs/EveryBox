// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendQueryParamsToUrl,
  buildRendererQueryParams,
  getShellTitleBarHeight,
  getTitleBarOverlayOptions,
  getWindowBackgroundColor
} from '../src/main/windowChrome'
import {
  AccountBadge,
  getContrastForeground,
  getContrastRatio,
  getRelativeLuminance
} from '../src/renderer/src/components/AccountIcon'
import {
  ASSISTANT_OVERLAY_BREAKPOINT,
  computeMailPaneLayout,
  MIN_READER_WIDTH
} from '../src/renderer/src/App'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(__dirname, '..', relPath), 'utf8')
}

function extractThemeBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!match) throw new Error(`Missing CSS block for ${selector}`)
  return match[1]
}

function extractCssVar(block: string, varName: string): string {
  const match = new RegExp(`${varName}\\s*:\\s*([^;]+);`).exec(block)
  if (!match) throw new Error(`Missing CSS variable ${varName}`)
  return match[1].trim()
}

describe('Window chrome & startup flash elimination', () => {
  it('resolves exact background and overlay colors for all 5 EveryBox themes including paper (#f0eee9)', () => {
    expect(getWindowBackgroundColor({ theme: 'dark', uiTheme: 'everybox' })).toBe('#11151d')
    expect(getWindowBackgroundColor({ theme: 'black', uiTheme: 'everybox' })).toBe('#000000')
    expect(getWindowBackgroundColor({ theme: 'graphite', uiTheme: 'everybox' })).toBe('#14181f')
    expect(getWindowBackgroundColor({ theme: 'light', uiTheme: 'everybox' })).toBe('#f4f6fa')
    expect(getWindowBackgroundColor({ theme: 'paper', uiTheme: 'everybox' })).toBe('#f0eee9')

    const paperOverlay = getTitleBarOverlayOptions({ theme: 'paper', uiTheme: 'everybox' })
    expect(paperOverlay.color).toBe('#f0eee9')
    expect(paperOverlay.height).toBe(48)
  })

  it('sets native Windows titleBarOverlay height dynamically per shell (48 EveryBox, 36 Outlook Classic, 56 Gmail)', () => {
    expect(getShellTitleBarHeight('everybox')).toBe(48)
    expect(getShellTitleBarHeight('outlook-classic')).toBe(36)
    expect(getShellTitleBarHeight('gmail')).toBe(56)

    expect(getTitleBarOverlayOptions({ theme: 'dark', uiTheme: 'everybox' }).height).toBe(48)
    expect(getTitleBarOverlayOptions({ theme: 'light', uiTheme: 'outlook-classic' }).height).toBe(36)
    expect(getTitleBarOverlayOptions({ theme: 'light', uiTheme: 'gmail' }).height).toBe(56)
  })

  it('builds and appends persisted theme query params for renderer startup', () => {
    const query = buildRendererQueryParams({ theme: 'paper', uiTheme: 'everybox' })
    expect(query).toEqual({ theme: 'paper', uiTheme: 'everybox' })
    const url = appendQueryParamsToUrl('http://localhost:5173/', query)
    expect(url).toBe('http://localhost:5173/?theme=paper&uiTheme=everybox')
  })

  it('removes hardcoded dark theme attribute from index.html and defers mainWindow.show() until ready-to-show', () => {
    const html = readRepoFile('src/renderer/index.html')
    expect(html).not.toContain('data-theme="dark"')

    const mainTs = readRepoFile('src/main/index.ts')
    expect(mainTs).toContain('show: false')
    expect(mainTs).toContain("mainWindow.once('ready-to-show', showMainWindow)")
    expect(mainTs).toContain('const fallbackShowTimer = setTimeout(showMainWindow')
  })
})

describe('Narrow-window 3-pane layout clamping', () => {
  it('overlays Assistant below 1160px and keeps ThreadReader >= 150px at 960px with sidebar + assistant open', () => {
    const layout = computeMailPaneLayout({
      viewportWidth: 960,
      sidebarVisible: true,
      sidebarWidth: 244,
      assistantOpen: true,
      assistantWidth: 390,
      threadListWidth: 340,
      activeView: 'mail'
    })
    expect(layout.overlaySidebar).toBe(false)
    expect(layout.overlayAssistant).toBe(true)
    expect(layout.effectiveAssistantWidth).toBe(0)
    expect(layout.remainingReaderWidth).toBeGreaterThanOrEqual(MIN_READER_WIDTH)
  })

  it('clamps ThreadList when sidebar + threadList widths are extreme at 960px so ThreadReader never crushes', () => {
    const layout = computeMailPaneLayout({
      viewportWidth: 960,
      sidebarVisible: true,
      sidebarWidth: 480,
      assistantOpen: false,
      assistantWidth: 390,
      threadListWidth: 960,
      activeView: 'mail'
    })
    expect(layout.remainingReaderWidth).toBeGreaterThanOrEqual(150)
    expect(layout.remainingReaderWidth).toBeGreaterThanOrEqual(MIN_READER_WIDTH)
  })

  it('switches Assistant from overlay to inline cleanly at the 1160px breakpoint while protecting ThreadReader', () => {
    const below = computeMailPaneLayout({
      viewportWidth: ASSISTANT_OVERLAY_BREAKPOINT - 1,
      sidebarVisible: true,
      sidebarWidth: 244,
      assistantOpen: true,
      assistantWidth: 390,
      threadListWidth: 340,
      activeView: 'mail'
    })
    const at = computeMailPaneLayout({
      viewportWidth: ASSISTANT_OVERLAY_BREAKPOINT,
      sidebarVisible: true,
      sidebarWidth: 244,
      assistantOpen: true,
      assistantWidth: 390,
      threadListWidth: 340,
      activeView: 'mail'
    })
    expect(below.overlayAssistant).toBe(true)
    expect(at.overlayAssistant).toBe(false)
    expect(below.remainingReaderWidth).toBeGreaterThanOrEqual(MIN_READER_WIDTH)
    expect(at.remainingReaderWidth).toBeGreaterThanOrEqual(MIN_READER_WIDTH)
  })

  it('overlays both Sidebar and Assistant below 900px and switches to single-pane mail below 720px', () => {
    const compact = computeMailPaneLayout({
      viewportWidth: 850,
      sidebarVisible: true,
      sidebarWidth: 244,
      assistantOpen: true,
      assistantWidth: 390,
      threadListWidth: 500,
      activeView: 'mail'
    })
    expect(compact.isCompactViewport).toBe(true)
    expect(compact.overlaySidebar).toBe(true)
    expect(compact.overlayAssistant).toBe(true)
    expect(compact.remainingReaderWidth).toBeGreaterThanOrEqual(MIN_READER_WIDTH)

    const single = computeMailPaneLayout({
      viewportWidth: 680,
      sidebarVisible: false,
      sidebarWidth: 244,
      assistantOpen: false,
      assistantWidth: 390,
      threadListWidth: 340,
      activeView: 'mail'
    })
    expect(single.isSinglePaneMail).toBe(true)
    expect(single.effectiveThreadListWidth).toBe(680)
  })
})

describe('WCAG contrast, semantic theme tokens & dynamic icon foregrounds', () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    if (root) {
      act(() => root?.unmount())
      root = null
    }
    if (container) {
      container.remove()
      container = null
    }
  })

  it('defines semantic --warning, --warning-soft, --danger-soft, --success-soft, and --bg-hover across all 5 themes', () => {
    const css = readRepoFile('src/renderer/src/styles/themes.css')
    const themeSelectors = [
      ':root,\r?\n\\[data-theme="dark"\\]',
      '[data-theme="black"]',
      '[data-theme="graphite"]',
      '[data-theme="light"]',
      '[data-theme="paper"]'
    ]
    const requiredTokens = ['--warning', '--warning-soft', '--danger-soft', '--success-soft', '--bg-hover']

    for (const sel of themeSelectors) {
      const block = sel.startsWith(':root')
        ? new RegExp(`${sel}\\s*\\{([^}]*)\\}`, 'm').exec(css)?.[1] || ''
        : extractThemeBlock(css, sel)
      expect(block.length).toBeGreaterThan(0)
      for (const token of requiredTokens) {
        expect(extractCssVar(block, token)).toBeTruthy()
      }
    }

    // Light & paper --warning must achieve >= 5.5:1 contrast on both --bg-main and --bg-sidebar
    const lightBlock = extractThemeBlock(css, '[data-theme="light"]')
    const paperBlock = extractThemeBlock(css, '[data-theme="paper"]')

    const lightWarn = getRelativeLuminance(extractCssVar(lightBlock, '--warning'))!
    const lightMain = getRelativeLuminance(extractCssVar(lightBlock, '--bg-main'))!
    const lightSidebar = getRelativeLuminance(extractCssVar(lightBlock, '--bg-sidebar'))!
    expect(getContrastRatio(lightWarn, lightMain)).toBeGreaterThanOrEqual(5.5)
    expect(getContrastRatio(lightWarn, lightSidebar)).toBeGreaterThanOrEqual(5.5)

    // Deepened light --success (#0f766e)
    expect(extractCssVar(lightBlock, '--success')).toBe('#0f766e')

    const paperWarn = getRelativeLuminance(extractCssVar(paperBlock, '--warning'))!
    const paperMain = getRelativeLuminance(extractCssVar(paperBlock, '--bg-main'))!
    const paperSidebar = getRelativeLuminance(extractCssVar(paperBlock, '--bg-sidebar'))!
    expect(getContrastRatio(paperWarn, paperMain)).toBeGreaterThanOrEqual(5.5)
    expect(getContrastRatio(paperWarn, paperSidebar)).toBeGreaterThanOrEqual(5.5)
    expect(extractCssVar(paperBlock, '--bg-sidebar')).toBe('#f0eee9')

    // Boosted OLED black account wash & rail separation
    const blackBlock = extractThemeBlock(css, '[data-theme="black"]')
    expect(parseFloat(extractCssVar(blackBlock, '--account-wash-active'))).toBeGreaterThan(13)
    expect(parseFloat(extractCssVar(blackBlock, '--account-rail-opacity'))).toBe(1)
  })

  it('computes high-contrast foreground (#0f172a vs #ffffff) for bright and dark account swatches', () => {
    const brightSwatches = ['#F5B841', '#2DD4BF', '#34C77B', '#94A3B8', '#A78BFA']
    for (const swatch of brightSwatches) {
      const fg = getContrastForeground(swatch)
      expect(fg).toBe('#0f172a')
      const ratio = getContrastRatio(getRelativeLuminance(swatch)!, getRelativeLuminance(fg)!)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }

    const darkSwatches = ['#1E3A8A', '#111827', '#7C2D12']
    for (const swatch of darkSwatches) {
      const fg = getContrastForeground(swatch)
      expect(fg).toBe('#ffffff')
      const ratio = getContrastRatio(getRelativeLuminance(swatch)!, getRelativeLuminance(fg)!)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('renders AccountBadge with dark foreground icon on bright swatches', () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root!.render(React.createElement(AccountBadge, { icon: 'star', color: '#F5B841', size: 'md' }))
    })
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.style.color).toBe('rgb(15, 23, 42)')
  })

  it('consolidates the EveryBox header into one 48px bar and replaces raw sparkles emoji & hardcoded amber', () => {
    const appTsx = readRepoFile('src/renderer/src/App.tsx')
    expect(appTsx).toContain('h-[48px]')
    expect(appTsx).toContain('data-testid="workspace-switcher-btn"')
    expect(appTsx).not.toContain('✨')

    const sidebarTsx = readRepoFile('src/renderer/src/components/Sidebar.tsx')
    expect(sidebarTsx).not.toContain('Top Drag + Compose Row')
    expect(sidebarTsx).not.toContain('#f59e0b')
    expect(sidebarTsx).not.toContain('#d99a1e')
  })
})
