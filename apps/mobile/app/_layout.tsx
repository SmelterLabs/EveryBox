import React, { useEffect } from 'react'
import { AppState, type AppStateStatus } from 'react-native'
import { Stack, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { getThemeTokens } from '@everybox/shared'
import { watchInboxesWhileOpen } from '../modules/everybox-mail-native/src'
import { checkMailQuietly, syncCalendarsQuietly, useMobileStore } from '../src/store/useMobileStore'
import { UndoFuseSnackbar } from '../src/components/UndoFuseSnackbar'

function GlobalSnackbarHost() {
  const insets = useSafeAreaInsets()
  const segments = useSegments()
  const inTabs = segments[0] === '(tabs)'
  const bottomOffset = inTabs ? 68 + insets.bottom + 12 : Math.max(16, insets.bottom + 12)
  return <UndoFuseSnackbar bottomOffset={bottomOffset} />
}

// While the app is on screen, accounts without a server announcement are asked for new mail this often
const OPEN_APP_CHECK_MS = 45_000
// Avoid hammering servers when briefly switching apps (e.g., copying a 2FA code)
const RESUME_DEBOUNCE_MS = 25_000

export default function RootLayout() {
  const themeId = useMobileStore((s) => s.themeId)
  const initApp = useMobileStore((s) => s.initApp)
  const theme = getThemeTokens(themeId)

  useEffect(() => {
    initApp()
  }, [initApp])

  // On screen: IMAP servers announce new mail over an open connection, the other accounts are asked on a
  // calm timer, and coming back after being away checks everything at once. Off screen all of that stops.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    let wasActive = false
    let checking = false
    let lastCheckedAt = Date.now()
    const follow = (status: AppStateStatus): void => {
      const active = status === 'active'
      if (active === wasActive) return
      wasActive = active
      void watchInboxesWhileOpen(active)
      clearInterval(timer)
      if (!active) return
      // initApp runs its own first sync, so the first time on screen (or a quick app switch) needs no extra check
      const now = Date.now()
      if (useMobileStore.getState().initialized && now - lastCheckedAt >= RESUME_DEBOUNCE_MS) {
        lastCheckedAt = now
        void checkMailQuietly({})
        void syncCalendarsQuietly()
      }
      timer = setInterval(() => {
        // A slow server must not let checks pile up behind each other
        if (checking) return
        checking = true
        lastCheckedAt = Date.now()
        void syncCalendarsQuietly()
        void checkMailQuietly({ polledOnly: true }).finally(() => {
          checking = false
        })
      }, OPEN_APP_CHECK_MS)
    }
    follow(AppState.currentState)
    const sub = AppState.addEventListener('change', follow)
    return () => {
      sub.remove()
      clearInterval(timer)
      void watchInboxesWhileOpen(false)
    }
  }, [])

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: theme.bgMain }}>
      <SafeAreaProvider>
        <StatusBar style={theme.statusBarStyle} translucent backgroundColor="transparent" />
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: theme.bgMain },
            animation: 'slide_from_right'
          }}
        >
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="thread/[id]" options={{ headerShown: false }} />
          <Stack.Screen
            name="compose"
            options={{
              headerShown: false,
              presentation: 'modal',
              animation: 'slide_from_bottom'
            }}
          />
          <Stack.Screen name="settings" options={{ headerShown: false }} />
          <Stack.Screen name="triage" options={{ headerShown: false }} />
          <Stack.Screen name="subscriptions" options={{ headerShown: false }} />
          <Stack.Screen name="assistant" options={{ headerShown: false }} />
          <Stack.Screen name="add-account" options={{ headerShown: false }} />
          <Stack.Screen name="pair-desktop" options={{ headerShown: false }} />
          <Stack.Screen name="onboarding" options={{ headerShown: false, animation: 'fade' }} />
        </Stack>
        <GlobalSnackbarHost />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}
