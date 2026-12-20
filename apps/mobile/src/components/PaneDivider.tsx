import React, { useCallback, useMemo } from 'react'
import { StyleSheet, View, type AccessibilityActionEvent } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
  interpolateColor,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue
} from 'react-native-reanimated'
import * as Haptics from 'expo-haptics'

/** Width of the invisible grab zone centred on the hairline between the panes */
export const PANE_DIVIDER_HIT_WIDTH = 24
const GRIP_HEIGHT = 40
const GRIP_HEIGHT_ACTIVE = 56
const ACCESSIBILITY_STEP = 32

interface PaneDividerProps {
  /** The live list width; dragging writes to it every frame without a React render */
  listWidth: SharedValue<number>
  /** Distance from the frame's left edge to where the list starts (the folder pane, when shown) */
  offsetLeft: number
  min: number
  max: number
  /** Called once when a drag (or an accessibility step) ends, with the width to keep */
  onCommit: (width: number) => void
  /** Double tap: back to the layout's default width */
  onReset: () => void
  gripColor: string
  activeColor: string
}

/**
 * The draggable bar between the thread list and the reader on tablet layouts. It sits on top of the
 * hairline between the panes as a 24 dp wide touch strip, so it takes no space from either pane.
 * Its own gesture handles the touch, so list scrolling, row swipes and the edge swipe never see it.
 */
export function PaneDivider({
  listWidth,
  offsetLeft,
  min,
  max,
  onCommit,
  onReset,
  gripColor,
  activeColor
}: PaneDividerProps) {
  const active = useSharedValue(0)
  const startWidth = useSharedValue(0)

  const dragStarted = useCallback(() => {
    void Haptics.selectionAsync()
  }, [])
  const resetWidth = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    onReset()
  }, [onReset])

  const gesture = useMemo(() => {
    const pan = Gesture.Pan()
      .activeOffsetX([-3, 3])
      .onBegin(() => {
        active.value = withTiming(1, { duration: 120 })
      })
      .onStart(() => {
        startWidth.value = listWidth.value
        runOnJS(dragStarted)()
      })
      .onUpdate((e) => {
        listWidth.value = Math.min(max, Math.max(min, startWidth.value + e.translationX))
      })
      .onEnd(() => {
        runOnJS(onCommit)(Math.round(listWidth.value))
      })
      .onFinalize(() => {
        active.value = withTiming(0, { duration: 180 })
      })
    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDelay(320)
      .onStart(() => {
        runOnJS(resetWidth)()
      })
    return Gesture.Race(pan, doubleTap)
  }, [active, startWidth, listWidth, min, max, onCommit, dragStarted, resetWidth])

  const stripStyle = useAnimatedStyle(() => ({
    // Centred on the reader's 1 dp left border, which is the visible hairline
    left: offsetLeft + listWidth.value + 0.5 - PANE_DIVIDER_HIT_WIDTH / 2
  }))
  const lineStyle = useAnimatedStyle(() => ({ opacity: active.value * 0.6 }))
  const gripStyle = useAnimatedStyle(() => ({
    height: GRIP_HEIGHT + (GRIP_HEIGHT_ACTIVE - GRIP_HEIGHT) * active.value,
    width: 4 + 2 * active.value,
    backgroundColor: interpolateColor(active.value, [0, 1], [gripColor, activeColor])
  }))

  const onAccessibilityAction = useCallback(
    (event: AccessibilityActionEvent) => {
      const name = event.nativeEvent.actionName
      if (name === 'activate') {
        resetWidth()
        return
      }
      const step = name === 'increment' ? ACCESSIBILITY_STEP : name === 'decrement' ? -ACCESSIBILITY_STEP : 0
      if (step === 0) return
      const next = Math.round(Math.min(max, Math.max(min, listWidth.value + step)))
      listWidth.value = next
      onCommit(next)
    },
    [listWidth, max, min, onCommit, resetWidth]
  )

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        collapsable={false}
        style={[styles.strip, stripStyle]}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Message list width"
        accessibilityHint="Drag sideways to resize the message list. Double-tap to reset."
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'activate' }]}
        onAccessibilityAction={onAccessibilityAction}
        testID="pane-divider"
      >
        <Animated.View pointerEvents="none" style={[styles.activeLine, { backgroundColor: activeColor }, lineStyle]} />
        <View pointerEvents="none" style={styles.gripAnchor}>
          <Animated.View style={[styles.grip, gripStyle]} />
        </View>
      </Animated.View>
    </GestureDetector>
  )
}

const styles = StyleSheet.create({
  strip: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: PANE_DIVIDER_HIT_WIDTH,
    zIndex: 20
  },
  activeLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: PANE_DIVIDER_HIT_WIDTH / 2 - 1,
    width: 2
  },
  gripAnchor: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center'
  },
  grip: {
    borderRadius: 3
  }
})
