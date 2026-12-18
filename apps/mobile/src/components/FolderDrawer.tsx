import React, { useEffect, useState } from 'react'
import { Modal, Pressable, StyleSheet, View } from 'react-native'
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler'
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming
} from 'react-native-reanimated'
import { getThemeTokens, type ThemeId } from '@everybox/shared'

const OPEN_MS = 220
const CLOSE_MS = 180

/**
 * Slide-out left drawer for narrow layouts. It covers the whole screen (tab bar included) while
 * open, and closes on a tap outside, the back button, or a swipe to the left.
 */
export const FolderDrawer: React.FC<{
  open: boolean
  onClose: () => void
  width: number
  themeId: ThemeId
  children: React.ReactNode
}> = ({ open, onClose, width, themeId, children }) => {
  const theme = getThemeTokens(themeId)
  // Stays mounted through the closing slide
  const [mounted, setMounted] = useState(open)
  const offset = useSharedValue(-width)

  useEffect(() => {
    if (open) {
      setMounted(true)
      offset.value = withTiming(0, { duration: OPEN_MS, easing: Easing.out(Easing.cubic) })
    } else if (mounted) {
      offset.value = withTiming(
        -width,
        { duration: CLOSE_MS, easing: Easing.in(Easing.cubic) },
        (finished) => {
          if (finished) runOnJS(setMounted)(false)
        }
      )
    }
  }, [open, mounted, offset, width])

  const dragClosed = Gesture.Pan()
    .activeOffsetX(-14)
    .failOffsetY([-16, 16])
    .onUpdate((e) => {
      offset.value = Math.min(0, e.translationX)
    })
    .onEnd((e) => {
      if (e.translationX < -width * 0.3 || e.velocityX < -600) {
        runOnJS(onClose)()
      } else {
        offset.value = withTiming(0, { duration: 140 })
      }
    })

  const panelStyle = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }))
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: Math.max(0, Math.min(1, 1 + offset.value / width))
  }))

  if (!mounted) return null

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.root}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close folders"
          />
        </Animated.View>
        <GestureDetector gesture={dragClosed}>
          <Animated.View
            style={[
              styles.panel,
              { width, backgroundColor: theme.bgMain, borderRightColor: theme.borderSubtle },
              panelStyle
            ]}
          >
            <View style={styles.content}>{children}</View>
          </Animated.View>
        </GestureDetector>
      </GestureHandlerRootView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1
  },
  backdrop: {
    backgroundColor: 'rgba(0, 0, 0, 0.5)'
  },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRightWidth: 1,
    elevation: 16
  },
  content: {
    flex: 1
  }
})
