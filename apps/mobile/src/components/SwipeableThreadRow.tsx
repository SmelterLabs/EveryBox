import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming
} from 'react-native-reanimated'
import { LinearGradient } from 'expo-linear-gradient'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { Archive, Bell, Check, Clock, Copy, Inbox, Paperclip, Reply, Sparkles, Star, Trash2 } from 'lucide-react-native'
import {
  getThemeTokens,
  hexToRgba,
  MOBILE_LAYOUT_TOKENS,
  type AccountRowStyle,
  type ThemeId
} from '@everybox/shared'
import type { MobileThreadItem } from '../data/demoData'
import { sendingDomain } from '../data/composeLogic'
import { AccountBadge } from './AccountBadge'

const SWIPE_THRESHOLD = 84
const EDGE_EXCLUSION_DP = MOBILE_LAYOUT_TOKENS.swipeEdgeExclusionRecDp // 36dp

interface SwipeableThreadRowProps {
  thread: MobileThreadItem
  themeId: ThemeId
  rowStyle: AccountRowStyle
  showAccountTint: boolean
  isSelected?: boolean
  /** Open in the reader pane beside the list (tablet layouts) */
  isActive?: boolean
  rightSwipeLabel?: string
  rightSwipeIcon?: 'archive' | 'inbox'
  /** When a snoozed conversation comes back, such as "Tomorrow"; absent when it is not snoozed */
  snoozeLabel?: string
  /** When its follow-up reminder is due; absent when it has none */
  reminderLabel?: string
  /** True once that reminder is due */
  reminderDue?: boolean
  onPress: (thread: MobileThreadItem) => void
  onLongPress?: (threadId: string) => void
  onArchive: (threadId: string) => void
  onTrash: (threadId: string) => void
}

export const SwipeableThreadRow: React.FC<SwipeableThreadRowProps> = React.memo(({
  thread,
  themeId,
  rowStyle,
  showAccountTint,
  isSelected = false,
  isActive = false,
  rightSwipeLabel = 'Archive',
  rightSwipeIcon = 'archive',
  snoozeLabel,
  reminderLabel,
  reminderDue = false,
  onPress,
  onLongPress,
  onArchive,
  onTrash
}) => {
  const theme = getThemeTokens(themeId)
  const { width: windowWidth } = useWindowDimensions()
  const [copiedCode, setCopiedCode] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const screenWidthSv = useSharedValue(windowWidth)
  const translateX = useSharedValue(0)
  const rowOpacity = useSharedValue(1)
  const allowSwipe = useSharedValue(false)
  const didHaptic = useSharedValue(false)
  const didCommit = useSharedValue(false)

  useEffect(() => {
    screenWidthSv.value = windowWidth
  }, [windowWidth, screenWidthSv])

  // Reset copiedCode and cancel pending timeout on FlashList recycle or unmount
  useEffect(() => {
    setCopiedCode(false)
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [thread.id])

  // Reset shared animation values immediately when FlashList recycles this row for a different thread
  const lastThreadIdRef = useRef(thread.id)
  if (lastThreadIdRef.current !== thread.id) {
    lastThreadIdRef.current = thread.id
    translateX.value = 0
    rowOpacity.value = 1
    didCommit.value = false
  }

  const callbacksRef = useRef({ threadId: thread.id, onArchive, onTrash })
  callbacksRef.current = { threadId: thread.id, onArchive, onTrash }

  const triggerThresholdHaptic = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
  }

  const handleArchive = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    callbacksRef.current.onArchive(callbacksRef.current.threadId)
  }

  const handleTrash = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)
    callbacksRef.current.onTrash(callbacksRef.current.threadId)
  }

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-18, 18])
        .failOffsetY([-12, 12])
        .onBegin((e) => {
          if (didCommit.value) return
          // Strictly ignore touches inside outer 36dp edges so Android Predictive Back always wins
          const insideSafeZone =
            e.absoluteX >= EDGE_EXCLUSION_DP &&
            e.absoluteX <= screenWidthSv.value - EDGE_EXCLUSION_DP
          allowSwipe.value = insideSafeZone
          didHaptic.value = false
        })
        .onUpdate((e) => {
          if (!allowSwipe.value || didCommit.value) return
          const clamped = Math.max(-180, Math.min(180, e.translationX))
          translateX.value = clamped
          if (Math.abs(clamped) >= SWIPE_THRESHOLD && !didHaptic.value) {
            didHaptic.value = true
            runOnJS(triggerThresholdHaptic)()
          } else if (Math.abs(clamped) < SWIPE_THRESHOLD && didHaptic.value) {
            didHaptic.value = false
          }
        })
        .onEnd(() => {
          if (!allowSwipe.value || didCommit.value) {
            if (!didCommit.value) translateX.value = withSpring(0)
            return
          }
          if (translateX.value >= SWIPE_THRESHOLD) {
            didCommit.value = true
            rowOpacity.value = withTiming(0, { duration: 140 })
            translateX.value = withTiming(
              screenWidthSv.value,
              { duration: 140, easing: Easing.out(Easing.cubic) },
              (finished) => {
                if (finished) runOnJS(handleArchive)()
              }
            )
          } else if (translateX.value <= -SWIPE_THRESHOLD) {
            didCommit.value = true
            rowOpacity.value = withTiming(0, { duration: 140 })
            translateX.value = withTiming(
              -screenWidthSv.value,
              { duration: 140, easing: Easing.out(Easing.cubic) },
              (finished) => {
                if (finished) runOnJS(handleTrash)()
              }
            )
          } else {
            translateX.value = withSpring(0, { damping: 22, stiffness: 280 })
          }
        })
        .onFinalize(() => {
          if (!didCommit.value && translateX.value !== 0) {
            translateX.value = withSpring(0, { damping: 22, stiffness: 280 })
          }
        }),
    []
  )

  const rowAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
    opacity: rowOpacity.value
  }))

  const rightActionStyle = useAnimatedStyle(() => ({
    opacity: translateX.value > 8 ? Math.min(1, translateX.value / SWIPE_THRESHOLD) : 0
  }))

  const leftActionStyle = useAnimatedStyle(() => ({
    opacity: translateX.value < -8 ? Math.min(1, Math.abs(translateX.value) / SWIPE_THRESHOLD) : 0
  }))

  const effectiveStyle: AccountRowStyle = showAccountTint ? rowStyle : 'dot'
  const showBar = showAccountTint && (effectiveStyle === 'gradient' || effectiveStyle === 'bar')
  const showGradient = showAccountTint && effectiveStyle === 'gradient'

  const handleCopyCode = async () => {
    if (!thread.signInCode) return
    await Clipboard.setStringAsync(thread.signInCode.replace(/\s+/g, ''))
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    setCopiedCode(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopiedCode(false)
    }, 1800)
  }

  return (
    <View style={styles.outerWrap}>
      {/* Swipe Right -> Archive / Move to Inbox backdrop */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.swipeBackdrop,
          styles.swipeLeftBackdrop,
          { backgroundColor: theme.isDark ? 'rgba(45, 212, 191, 0.22)' : 'rgba(15, 118, 110, 0.16)' },
          rightActionStyle
        ]}
      >
        {rightSwipeIcon === 'inbox' ? (
          <Inbox size={20} color={theme.success} strokeWidth={2.2} />
        ) : (
          <Archive size={20} color={theme.success} strokeWidth={2.2} />
        )}
        <Text style={[styles.swipeLabel, { color: theme.success }]}>{rightSwipeLabel}</Text>
      </Animated.View>

      {/* Swipe Left -> Delete backdrop */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.swipeBackdrop,
          styles.swipeRightBackdrop,
          { backgroundColor: theme.dangerSoft },
          leftActionStyle
        ]}
      >
        <Text style={[styles.swipeLabel, { color: theme.danger }]}>Trash</Text>
        <Trash2 size={20} color={theme.danger} strokeWidth={2.2} />
      </Animated.View>

      <GestureDetector gesture={pan}>
        <Animated.View style={[styles.rowContainer, rowAnimatedStyle]}>
          <Pressable
            onPress={() => onPress(thread)}
            onLongPress={onLongPress ? () => onLongPress(thread.id) : undefined}
            delayLongPress={260}
            android_ripple={{ color: theme.bgHover }}
            style={[
              styles.row,
              {
                backgroundColor: isSelected || isActive ? theme.bgSelected : theme.bgList
              }
            ]}
          >
            {showGradient && !isSelected && !isActive && (
              <LinearGradient
                pointerEvents="none"
                colors={[
                  hexToRgba(thread.accountColor, theme.accountWashPeakAlpha),
                  hexToRgba(thread.accountColor, theme.accountWashMidAlpha),
                  'transparent'
                ]}
                locations={[0, 0.38, theme.accountWashFadeStopPercent / 100]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={StyleSheet.absoluteFill}
              />
            )}

            {showBar && (
              <View
                pointerEvents="none"
                style={[styles.leftAccPill, { backgroundColor: thread.accountColor }]}
              />
            )}

            {/* Unread dot */}
            <View style={styles.unreadSlot}>
              {!thread.isRead && (
                <View style={[styles.unreadDot, { backgroundColor: theme.accent }]} />
              )}
            </View>

            {/* Sender Avatar + Account Colored Symbol Badge */}
            <View style={styles.avatarWrap}>
              <View
                style={[
                  styles.avatar,
                  { backgroundColor: isSelected ? theme.accent : theme.bgElevated }
                ]}
              >
                {isSelected ? (
                  <Check size={18} color={theme.onPrimary} strokeWidth={2.6} />
                ) : (
                  <Text style={[styles.avatarText, { color: theme.textSecondary }]}>
                    {thread.initials}
                  </Text>
                )}
              </View>
              {showAccountTint && !isSelected && (
                <View style={styles.avatarBadgePos}>
                  <AccountBadge
                    icon={thread.accountIcon}
                    color={thread.accountColor}
                    size="xs"
                    borderColor={theme.bgList}
                  />
                </View>
              )}
            </View>

            {/* Content */}
            <View style={styles.content}>
              <View style={styles.line1}>
                <View style={styles.senderCluster}>
                  {thread.isReplied && (
                    <Reply
                      size={13}
                      color={theme.accentText}
                      strokeWidth={2.4}
                      style={{ marginRight: 2 }}
                    />
                  )}
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.senderName,
                      {
                        color: theme.textPrimary,
                        fontWeight: !thread.isRead ? '700' : '500'
                      }
                    ]}
                  >
                    {thread.latestFrom.name}
                  </Text>
                  {thread.messageCount > 1 && (
                    <Text style={[styles.msgCount, { color: theme.textMuted }]}>
                      {thread.messageCount}
                    </Text>
                  )}
                </View>

                <View style={styles.metaCluster}>
                  {thread.isStarred && (
                    <Star
                      size={13}
                      color={theme.amber}
                      fill={theme.amber}
                      strokeWidth={2}
                    />
                  )}
                  {Boolean(thread.aiDrafts) && (
                    <View style={[styles.aiSparkPill, { backgroundColor: theme.amberSoft }]}>
                      <Sparkles size={11} color={theme.amber} strokeWidth={2.2} />
                    </View>
                  )}
                  {snoozeLabel && (
                    <View accessible accessibilityLabel={`Snoozed until ${snoozeLabel}`} style={styles.markerPill}>
                      <Clock size={11} color={theme.accentText} strokeWidth={2.2} />
                      <Text style={[styles.markerText, { color: theme.accentText }]}>{snoozeLabel}</Text>
                    </View>
                  )}
                  {reminderLabel && (
                    <View
                      accessible
                      accessibilityLabel={reminderDue ? 'Follow-up due' : `Follow-up reminder ${reminderLabel}`}
                      style={styles.markerPill}
                    >
                      <Bell size={11} color={reminderDue ? theme.amber : theme.textSecondary} strokeWidth={2.2} />
                      <Text style={[styles.markerText, { color: reminderDue ? theme.amber : theme.textSecondary }]}>
                        {reminderDue ? 'Due' : reminderLabel}
                      </Text>
                    </View>
                  )}
                  {thread.hasAttachments && (
                    <Paperclip size={12} color={theme.textMuted} strokeWidth={2.1} />
                  )}
                  <Text style={[styles.timeText, { color: theme.textMuted }]}>
                    {thread.timeLabel}
                  </Text>
                </View>
              </View>

              <Text
                numberOfLines={1}
                style={[
                  styles.subject,
                  {
                    color: !thread.isRead ? theme.textPrimary : theme.textSecondary,
                    fontWeight: !thread.isRead ? '600' : '400'
                  }
                ]}
              >
                {thread.subject}
              </Text>

              <Text numberOfLines={1} style={[styles.snippet, { color: theme.textMuted }]}>
                {thread.snippet}
              </Text>

              {thread.signInCode && (
                <Pressable
                  onPress={() => void handleCopyCode()}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 12 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Copy sign-in code ${thread.signInCode} from ${sendingDomain(thread.latestFrom.email)}`}
                  style={[
                    styles.codePill,
                    {
                      backgroundColor: copiedCode
                        ? theme.isDark
                          ? 'rgba(45, 212, 191, 0.20)'
                          : 'rgba(15, 118, 110, 0.14)'
                        : theme.accentSoft,
                      borderColor: copiedCode ? theme.success : theme.accent
                    }
                  ]}
                >
                  <Text
                    style={[
                      styles.codePillText,
                      { color: copiedCode ? theme.success : theme.accentText }
                    ]}
                  >
                    {copiedCode ? `Copied ${thread.signInCode}` : thread.signInCode}
                  </Text>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="head"
                    style={[styles.codePillDomain, { color: copiedCode ? theme.success : theme.accentText }]}
                  >
                    from {sendingDomain(thread.latestFrom.email)}
                  </Text>
                  <Copy
                    size={12}
                    color={copiedCode ? theme.success : theme.accentText}
                    strokeWidth={2.3}
                  />
                </Pressable>
              )}
            </View>
          </Pressable>
        </Animated.View>
      </GestureDetector>
    </View>
  )
})

const styles = StyleSheet.create({
  markerPill: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  markerText: { fontSize: 11, fontWeight: '700' },
  outerWrap: {
    marginHorizontal: 8,
    marginBottom: 4,
    borderRadius: 12,
    overflow: 'hidden'
  },
  swipeBackdrop: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    gap: 8
  },
  swipeLeftBackdrop: {
    justifyContent: 'flex-start'
  },
  swipeRightBackdrop: {
    justifyContent: 'flex-end'
  },
  swipeLabel: {
    fontSize: 13,
    fontWeight: '700'
  },
  rowContainer: {
    borderRadius: 12,
    overflow: 'hidden'
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 11,
    paddingLeft: 12,
    paddingRight: 12,
    gap: 10,
    minHeight: 76
  },
  leftAccPill: {
    position: 'absolute',
    left: 3,
    top: 10,
    bottom: 10,
    width: 3,
    borderRadius: 999
  },
  unreadSlot: {
    width: 8,
    paddingTop: 15,
    alignItems: 'center'
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 999
  },
  avatarWrap: {
    width: 40,
    height: 40,
    marginTop: 1
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  avatarText: {
    fontSize: 13,
    fontWeight: '700'
  },
  avatarBadgePos: {
    position: 'absolute',
    right: -2,
    bottom: -2
  },
  content: {
    flex: 1,
    minWidth: 0
  },
  line1: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  senderCluster: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minWidth: 0
  },
  senderName: {
    fontSize: 14.5,
    flexShrink: 1
  },
  msgCount: {
    fontSize: 12,
    fontVariant: ['tabular-nums']
  },
  metaCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  aiSparkPill: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 6
  },
  timeText: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums']
  },
  subject: {
    fontSize: 13.5,
    marginTop: 2
  },
  snippet: {
    fontSize: 12.5,
    marginTop: 2
  },
  codePill: {
    marginTop: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1
  },
  codePillDomain: { fontSize: 11.5, flexShrink: 1 },
  codePillText: {
    fontFamily: 'monospace',
    fontSize: 12.5,
    fontWeight: '700',
    letterSpacing: 0.6
  }
})
