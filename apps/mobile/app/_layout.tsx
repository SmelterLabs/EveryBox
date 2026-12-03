import React, { useEffect } from 'react'
import { AppState, type AppStateStatus } from 'react-native'
import { Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { getThemeTokens } from '@everybox/shared'
import { watchInboxesWhileOpen } from '../modules/everybox-mail-native/src'
import { checkMailQuietly, useMobileStore } from '../src/store/useMobileStore'

// While the app is on screen, accounts without a server announcement are asked for new mail this often
const OPEN_APP_CHECK_MS = 15_000

export default function RootLayout() {
  const themeId = useMobileStore((s) => s.themeId)
  const initApp = useMobileStore((s) => s.initApp)
  const theme = getThemeTokens(themeId)

  useEffect(() => {
    initApp()
  }, [initApp])

  // On screen: IMAP servers announce new mail over an open connection, the other accounts are asked on a
  // short timer, and coming back to the app checks everything at once. Off screen all of that stops.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    let wasActive = false
    let checking = false
    const follow = (status: AppStateStatus): void => {
      const active = status === 'active'
      if (active === wasActive) return
      wasActive = active
      void watchInboxesWhileOpen(active)
      clearInterval(timer)
      if (!active) return
      // initApp runs its own first sync, so the first time on screen needs no extra check
      if (useMobileStore.getState().initialized) void checkMailQuietly({})
      timer = setInterval(() => {
        // A slow server must not let checks pile up behind each other
        if (checking) return
        checking = true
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
          <Stack.Screen name="add-account" options={{ headerShown: false }} />
          <Stack.Screen name="pair-desktop" options={{ headerShown: false }} />
          <Stack.Screen name="onboarding" options={{ headerShown: false, animation: 'fade' }} />
        </Stack>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}
