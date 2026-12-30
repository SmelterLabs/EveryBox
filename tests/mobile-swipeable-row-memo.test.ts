// @vitest-environment jsdom
import React, { act, useCallback, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MobileThreadItem } from '../apps/mobile/src/data/demoData'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let pressableRenderCount = 0

vi.mock('react-native', () => {
  const ReactLocal = require('react') as typeof import('react')
  return {
    View: ({ children }: { children?: React.ReactNode }) =>
      ReactLocal.createElement('div', null, children),
    Text: ({ children }: { children?: React.ReactNode }) =>
      ReactLocal.createElement('span', null, children),
    Pressable: ({
      children,
      onPress,
      onLongPress,
      accessibilityLabel
    }: {
      children?: React.ReactNode
      onPress?: () => void
      onLongPress?: () => void
      accessibilityLabel?: string
    }) => {
      pressableRenderCount += 1
      return ReactLocal.createElement(
        'button',
        {
          type: 'button',
          'aria-label': accessibilityLabel,
          onClick: onPress,
          onContextMenu: onLongPress
            ? (e: React.MouseEvent) => {
                e.preventDefault()
                onLongPress()
              }
            : undefined,
          'data-has-long-press': onLongPress ? 'true' : 'false'
        },
        children
      )
    },
    StyleSheet: {
      create: <T,>(styles: T): T => styles,
      absoluteFill: {},
      absoluteFillObject: {}
    },
    useWindowDimensions: () => ({ width: 400, height: 800, scale: 2, fontScale: 1 })
  }
})

vi.mock('react-native-gesture-handler', () => {
  const ReactLocal = require('react') as typeof import('react')
  const makeChain = () => {
    const chain: Record<string, (...args: unknown[]) => unknown> = {}
    for (const method of [
      'activeOffsetX',
      'failOffsetY',
      'onBegin',
      'onUpdate',
      'onEnd',
      'onFinalize'
    ]) {
      chain[method] = () => chain
    }
    return chain
  }
  return {
    Gesture: { Pan: () => makeChain() },
    GestureDetector: ({ children }: { children?: React.ReactNode }) =>
      ReactLocal.createElement(ReactLocal.Fragment, null, children)
  }
})

vi.mock('react-native-reanimated', () => {
  const ReactLocal = require('react') as typeof import('react')
  const AnimatedView = ({ children }: { children?: React.ReactNode }) =>
    ReactLocal.createElement('div', null, children)
  return {
    __esModule: true,
    default: { View: AnimatedView },
    Easing: { out: () => () => 0, cubic: () => 0 },
    runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: <T,>(value: T) => ({ value }),
    withSpring: <T,>(value: T) => value,
    withTiming: <T,>(value: T) => value
  }
})

vi.mock('expo-linear-gradient', () => {
  const ReactLocal = require('react') as typeof import('react')
  return {
    LinearGradient: () => ReactLocal.createElement('div', null)
  }
})

vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn(async () => undefined)
}))

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' }
}))

vi.mock('lucide-react-native', () => {
  const ReactLocal = require('react') as typeof import('react')
  const icon = () => ReactLocal.createElement('span', null)
  return {
    Archive: icon,
    Bell: icon,
    Check: icon,
    Clock: icon,
    Copy: icon,
    Inbox: icon,
    Paperclip: icon,
    Reply: icon,
    Sparkles: icon,
    Star: icon,
    Trash2: icon
  }
})

vi.mock('../apps/mobile/src/components/AccountBadge', () => {
  const ReactLocal = require('react') as typeof import('react')
  return {
    AccountBadge: () => ReactLocal.createElement('span', null)
  }
})

vi.mock('@everybox/shared', async () => {
  const actual = await import('../packages/shared/src/index')
  return {
    ...actual,
    getThemeTokens: (themeId: Parameters<typeof actual.getThemeTokens>[0]) => actual.getThemeTokens(themeId)
  }
})

const { SwipeableThreadRow } = await import('../apps/mobile/src/components/SwipeableThreadRow')

function buildThreads(count: number): MobileThreadItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `thread-${idx}`,
    accountId: 'acc-1',
    accountColor: '#3B82F6',
    accountIcon: 'mail',
    accountEmail: 'me@example.com',
    accountName: 'Work',
    group: 'Today',
    subject: `Subject ${idx}`,
    snippet: `Snippet ${idx}`,
    latestFrom: { name: `Sender ${idx}`, email: `sender${idx}@example.com` },
    initials: `S${idx % 10}`,
    lastMessageAt: 1_750_000_000_000 - idx * 60_000,
    timeLabel: '9:30 AM',
    messageCount: 1,
    isRead: idx % 2 === 0,
    isStarred: false,
    isReplied: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    labels: [],
    trackersBlocked: 0,
    messages: []
  }))
}

let root: Root | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  if (container) {
    container.remove()
    container = null
  }
})

describe('SwipeableThreadRow memo stability and onLongPress(threadId)', () => {
  it('re-renders only 1 of 50 rows when toggling selection with a stable onLongPress callback (vs 50/50 with an inline closure)', () => {
    const threads = buildThreads(50)
    const longPressedIds: string[] = []
    let toggleSelectionAt: ((id: string) => void) | null = null

    const ListHarness: React.FC<{ inlineOnLongPress?: boolean }> = ({ inlineOnLongPress = false }) => {
      const [selectedIds, setSelectedIds] = useState<string[]>([])
      const selectedSet = React.useMemo(() => new Set(selectedIds), [selectedIds])

      const handlePress = useCallback((_t: MobileThreadItem) => undefined, [])
      const handleLongPress = useCallback((threadId: string) => {
        longPressedIds.push(threadId)
        setSelectedIds((prev) =>
          prev.includes(threadId) ? prev.filter((x) => x !== threadId) : [...prev, threadId]
        )
      }, [])
      const handleArchive = useCallback((_threadId: string) => undefined, [])
      const handleTrash = useCallback((_threadId: string) => undefined, [])

      toggleSelectionAt = handleLongPress

      return React.createElement(
        'div',
        null,
        threads.map((thread) =>
          React.createElement(SwipeableThreadRow, {
            key: thread.id,
            thread,
            themeId: 'dark',
            rowStyle: 'gradient',
            showAccountTint: true,
            isSelected: selectedSet.has(thread.id),
            isActive: false,
            onPress: handlePress,
            onLongPress: inlineOnLongPress ? (id: string) => handleLongPress(id) : handleLongPress,
            onArchive: handleArchive,
            onTrash: handleTrash
          })
        )
      )
    }

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    pressableRenderCount = 0
    act(() => {
      root!.render(React.createElement(ListHarness, { inlineOnLongPress: false }))
    })
    expect(pressableRenderCount).toBe(50)

    // Toggle selection on a single row -> only that 1 row re-renders (49 skipped by React.memo)
    pressableRenderCount = 0
    act(() => {
      toggleSelectionAt!('thread-17')
    })
    expect(pressableRenderCount).toBe(1)

    // Triggering long-press through the rendered Pressable passes the row's thread.id
    // and re-renders only that 1 row (49 skipped by React.memo)
    const buttons = container.querySelectorAll('button[data-has-long-press="true"]')
    expect(buttons.length).toBe(50)
    pressableRenderCount = 0
    act(() => {
      buttons[3].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    })
    expect(longPressedIds).toEqual(['thread-17', 'thread-3'])
    expect(pressableRenderCount).toBe(1)

    // Contrast: an inline arrow onLongPress breaks React.memo and re-renders all 50 rows
    act(() => {
      root!.render(React.createElement(ListHarness, { inlineOnLongPress: true }))
    })
    pressableRenderCount = 0
    act(() => {
      toggleSelectionAt!('thread-25')
    })
    expect(pressableRenderCount).toBe(50)
  })

  it('omits Pressable onLongPress handler when onLongPress prop is not provided', () => {
    const [thread] = buildThreads(1)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    act(() => {
      root!.render(
        React.createElement(SwipeableThreadRow, {
          thread,
          themeId: 'dark',
          rowStyle: 'gradient',
          showAccountTint: true,
          onPress: () => undefined,
          onArchive: () => undefined,
          onTrash: () => undefined
        })
      )
    })

    const btn = container.querySelector('button')
    expect(btn?.getAttribute('data-has-long-press')).toBe('false')
  })

  it('passes a stable handleLongPressThread callback in apps/mobile/app/(tabs)/index.tsx without an inline arrow', () => {
    const indexSrc = readFileSync(
      resolve(__dirname, '../apps/mobile/app/(tabs)/index.tsx'),
      'utf8'
    )
    expect(indexSrc).toContain('onLongPress={handleLongPressThread}')
    expect(indexSrc).not.toContain('onLongPress={() => handleLongPressThread(')
  })
})
