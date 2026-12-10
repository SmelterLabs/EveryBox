import React, { useEffect } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming
} from 'react-native-reanimated'
import * as Haptics from 'expo-haptics'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../store/useMobileStore'

interface UndoFuseSnackbarProps {
  bottomOffset?: number
}

export const UndoFuseSnackbar: React.FC<UndoFuseSnackbarProps> = ({ bottomOffset = 16 }) => {
  const themeId = useMobileStore((s) => s.themeId)
  const toast = useMobileStore((s) => s.toast)
  const triggerUndo = useMobileStore((s) => s.triggerUndo)
  const theme = getThemeTokens(themeId)

  // Runs 100% on the Reanimated UI thread so toast countdown never blocks JS interactions
  const progress = useSharedValue(1)

  useEffect(() => {
    if (!toast || !toast.onUndo) return
    cancelAnimation(progress)
    progress.value = 1
    progress.value = withTiming(0, {
      duration: toast.durationMs,
      easing: Easing.linear
    })
    return () => cancelAnimation(progress)
  }, [toast?.id])

  const fuseBarStyle = useAnimatedStyle(() => ({
    width: `${Math.max(0, Math.min(100, progress.value * 100))}%`
  }))

  if (!toast) return null

  return (
    <View
      pointerEvents="box-none"
      style={[styles.host, { bottom: bottomOffset }]}
    >
      <View
        accessibilityLiveRegion="polite"
        style={[
          styles.snackbar,
          {
            backgroundColor: theme.bgElevated,
            borderColor: theme.borderStrong
          }
        ]}
      >
        <Text
          numberOfLines={1}
          style={[styles.message, { color: theme.textPrimary }]}
        >
          {toast.message}
        </Text>

        {toast.onUndo && (
          <Pressable
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
              triggerUndo()
            }}
            accessibilityRole="button"
            accessibilityLabel="Undo"
            style={styles.undoHitArea}
          >
            <View
              style={[
                styles.undoBtn,
                { backgroundColor: theme.accentSoft, borderColor: theme.borderStrong }
              ]}
            >
              <Text style={[styles.undoText, { color: theme.accentText }]}>Undo</Text>
              <Animated.View
                pointerEvents="none"
                style={[styles.fuseBar, { backgroundColor: theme.accent }, fuseBarStyle]}
              />
            </View>
          </Pressable>
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 14,
    right: 14,
    zIndex: 50
  },
  snackbar: {
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 14,
    paddingRight: 8,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    elevation: 6
  },
  message: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '600'
  },
  undoHitArea: {
    minWidth: 68,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center'
  },
  undoBtn: {
    width: 68,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center'
  },
  fuseBar: {
    position: 'absolute',
    left: 0,
    bottom: 0,
    alignSelf: 'flex-start',
    height: 3
  },
  undoText: {
    fontSize: 13,
    fontWeight: '700'
  }
})
