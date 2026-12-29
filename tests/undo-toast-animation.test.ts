// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'
import { UndoToast } from '../src/renderer/src/components/UndoToast'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(__dirname, '..', relPath), 'utf8')
}

const ACCOUNT: Account = {
  id: 'acc-1',
  provider: 'gmail',
  name: 'Work',
  email: 'alex@example.com',
  color: '#3b82f6',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle'
}

function makeSettings(uiTheme: 'everybox' | 'gmail' | 'outlook-classic' = 'everybox'): AppSettings {
  return {
    theme: 'dark',
    uiTheme,
    undoSendSeconds: 5,
    ai: { provider: 'unconfigured' },
    privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] },
    mcp: { enabled: false, allowMutations: false, hiddenAccountIds: [], hiddenFolders: [], hiddenSenders: [] }
  } as unknown as AppSettings
}

function installMockGlassmail(settings: AppSettings) {
  const target: Record<string, unknown> = {
    systemLocale: 'en-US',
    getSettings: vi.fn(async () => settings),
    getWaitingThreads: vi.fn(async () => []),
    getMailboxCounts: vi.fn(async () => ({}))
  }
  const api = new Proxy(target, {
    get(t, prop: string) {
      if (!(prop in t)) {
        t[prop] = prop.startsWith('on')
          ? vi.fn(() => () => undefined)
          : vi.fn(async () => (prop.startsWith('list') ? [] : null))
      }
      return t[prop]
    }
  })
  ;(window as unknown as { glassmail: unknown }).glassmail = api
  return api
}

describe('Undo toast compositor-only animation CSS contract', () => {
  it('removes dead SVG stroke-dashoffset animation and animates solely via transform: scaleX', () => {
    const css = readRepoFile('src/renderer/src/styles/themes.css')

    expect(css).not.toContain('undo-fuse-stroke')
    expect(css).not.toContain('undo-fuse-burn')
    expect(css).not.toContain('stroke-dashoffset')

    const keyframeMatch = /@keyframes\s+undo-toast-countdown\s*\{([\s\S]*?)\n\}/.exec(css)
    expect(keyframeMatch).not.toBeNull()
    const keyframeBody = keyframeMatch![1]
    expect(keyframeBody).toContain('transform: scaleX(1)')
    expect(keyframeBody).toContain('transform: scaleX(0)')
    expect(keyframeBody).not.toMatch(/\b(width|left|right|stroke-dashoffset)\b/)

    const barMatch = /\.undo-toast-bar\s*\{([\s\S]*?)\}/.exec(css)
    expect(barMatch).not.toBeNull()
    const barBody = barMatch![1]
    expect(barBody).toContain('transform-origin: left center')
    expect(barBody).toContain('will-change: transform')
    expect(barBody).toContain('animation-name: undo-toast-countdown')

    const toastMatch = /\.undo-toast\s*\{([\s\S]*?)\}/.exec(css)
    expect(toastMatch).not.toBeNull()
    expect(toastMatch![1]).toContain('overflow: hidden')

    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.undo-toast-bar\s*\{[\s\S]*?animation(?:-name)?:\s*none/)
    expect(css).toMatch(/\[data-ui-theme="outlook-classic"\]\s*\.undo-toast\s*\{[\s\S]*?--toast-radius:\s*0\.5rem/)
  })

  it('removes all undo-fuse-stroke references from renderer sources', () => {
    expect(readRepoFile('src/renderer/src/App.tsx')).not.toContain('undo-fuse-stroke')
    expect(readRepoFile('src/renderer/src/components/PopoutThreadWindow.tsx')).not.toContain('undo-fuse-stroke')
  })
})

describe('UndoToast component & shell integration', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAppStore.getState().clearToast()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('renders the countdown bar with exact durationMs, clips overflow, and renders no SVG', async () => {
    const onUndo = vi.fn()
    await act(async () =>
      root.render(
        React.createElement(UndoToast, {
          toast: { id: 101, message: 'Archived conversation', undo: async () => undefined, durationMs: 5000 },
          onUndo,
          shortcutLabel: 'Ctrl+Z',
          positionClassName: 'bottom-5 left-5'
        })
      )
    )

    const toastEl = container.querySelector<HTMLDivElement>('[data-testid="undo-toast"]')
    expect(toastEl).not.toBeNull()
    expect(toastEl?.className).toContain('overflow-hidden')
    expect(toastEl?.className).toContain('undo-toast')
    expect(toastEl?.querySelector('svg')).toBeNull()
    expect(toastEl?.querySelector('.undo-fuse-stroke')).toBeNull()

    const bar = container.querySelector<HTMLDivElement>('[data-testid="undo-toast-countdown-bar"]')
    expect(bar).not.toBeNull()
    expect(bar?.className).toContain('undo-toast-bar')
    expect(bar?.style.animationDuration).toBe('5000ms')
    expect(bar?.style.getPropertyValue('--undo-toast-duration')).toBe('5000ms')

    const button = toastEl?.querySelector<HTMLButtonElement>('button')
    expect(button?.textContent).toContain('Undo')
    expect(button?.textContent).toContain('Ctrl+Z')
    await act(async () => button?.click())
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('restarts the countdown bar DOM element cleanly when toast.id changes', async () => {
    const onUndo = vi.fn()
    await act(async () =>
      root.render(
        React.createElement(UndoToast, {
          toast: { id: 1, message: 'Archived conversation', undo: async () => undefined, durationMs: 5000 },
          onUndo,
          shortcutLabel: 'Ctrl+Z',
          positionClassName: 'bottom-5 left-5'
        })
      )
    )

    const firstBar = container.querySelector<HTMLDivElement>('[data-testid="undo-toast-countdown-bar"]')
    expect(firstBar).not.toBeNull()
    expect(firstBar?.style.animationDuration).toBe('5000ms')

    await act(async () =>
      root.render(
        React.createElement(UndoToast, {
          toast: {
            id: 2,
            message: 'Sending email…',
            undo: async () => undefined,
            actionLabel: 'Cancel send',
            durationMs: 10000
          },
          onUndo,
          shortcutLabel: 'Ctrl+Z',
          positionClassName: 'bottom-5 left-5'
        })
      )
    )

    const secondBar = container.querySelector<HTMLDivElement>('[data-testid="undo-toast-countdown-bar"]')
    expect(secondBar).not.toBeNull()
    expect(secondBar).not.toBe(firstBar)
    expect(secondBar?.style.animationDuration).toBe('10000ms')
    expect(secondBar?.style.getPropertyValue('--undo-toast-duration')).toBe('10000ms')
    expect(container.querySelector('button')?.textContent).toBe('Cancel send')
  })

  it('omits the countdown bar and button for plain informational toasts without undo', async () => {
    await act(async () =>
      root.render(
        React.createElement(UndoToast, {
          toast: { id: 5, message: 'Undone: Archived conversation', durationMs: 2500 },
          onUndo: vi.fn(),
          positionClassName: 'bottom-5 left-5'
        })
      )
    )

    expect(container.querySelector('[data-testid="undo-toast"]')?.textContent).toContain('Undone: Archived conversation')
    expect(container.querySelector('[data-testid="undo-toast-countdown-bar"]')).toBeNull()
    expect(container.querySelector('button')).toBeNull()
  })

  it.each([
    ['everybox', 'bottom-5'],
    ['gmail', 'bottom-5'],
    ['outlook-classic', 'bottom-9']
  ] as const)('renders the compositor Undo toast in App under %s theme', async (uiTheme, expectedBottomClass) => {
    const settings = makeSettings(uiTheme)
    installMockGlassmail(settings)
    const performUndo = vi.fn(async () => true)
    useAppStore.setState({
      settings,
      accounts: [ACCOUNT],
      toast: {
        id: 42,
        message: 'Moved 2 conversations to Archive',
        undo: async () => undefined,
        durationMs: 7500
      },
      bootstrap: vi.fn(async () => undefined),
      refreshAll: vi.fn(async () => undefined),
      checkForUpdates: vi.fn(async () => null),
      performUndo
    })

    await act(async () => root.render(React.createElement(App)))

    const toastEl = container.querySelector<HTMLDivElement>('[data-testid="undo-toast"]')
    expect(toastEl).not.toBeNull()
    expect(toastEl?.className).toContain(expectedBottomClass)
    expect(toastEl?.querySelector('svg')).toBeNull()

    const bar = container.querySelector<HTMLDivElement>('[data-testid="undo-toast-countdown-bar"]')
    expect(bar).not.toBeNull()
    expect(bar?.style.animationDuration).toBe('7500ms')

    await act(async () => toastEl?.querySelector<HTMLButtonElement>('button')?.click())
    expect(performUndo).toHaveBeenCalledTimes(1)
  })

  it('renders the compositor Undo toast in PopoutThreadWindow without SVG and honors actionLabel + live region', async () => {
    const settings = makeSettings('everybox')
    installMockGlassmail(settings)
    useAppStore.setState({
      settings,
      accounts: [ACCOUNT],
      selectThread: vi.fn(async () => undefined),
      toast: {
        id: 77,
        message: 'Sending email…',
        undo: async () => undefined,
        actionLabel: 'Cancel send',
        durationMs: 5000
      }
    })

    await act(async () => root.render(React.createElement(PopoutThreadWindow, { threadId: 't-1' })))

    const toastEl = container.querySelector<HTMLDivElement>('[data-testid="undo-toast"]')
    expect(toastEl).not.toBeNull()
    expect(toastEl?.getAttribute('role')).toBe('status')
    expect(toastEl?.getAttribute('aria-live')).toBe('polite')
    expect(toastEl?.querySelector('svg')).toBeNull()
    expect(toastEl?.querySelector('button')?.textContent).toBe('Cancel send')
    expect(container.querySelector<HTMLDivElement>('[data-testid="undo-toast-countdown-bar"]')?.style.animationDuration).toBe(
      '5000ms'
    )
  })
})
