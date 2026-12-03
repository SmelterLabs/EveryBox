import 'react-native-gesture-handler'
import React from 'react'
import { AppRegistry, AppState } from 'react-native'
import { registerRootComponent } from 'expo'
import { ExpoRoot } from 'expo-router'
import { checkMailQuietly } from './src/store/useMobileStore'

// Timers run on the display's frame clock, which Android can stop for an app that is off screen, and
// fetch() hands over every response through a zero-delay timer: a background mail check would wait for
// ever. Off screen, zero-delay timers run as immediates instead, which do not use that clock.
const frameClockSetTimeout = global.setTimeout
global.setTimeout = (fn, ms, ...args) =>
  !ms && AppState.currentState !== 'active' ? (setImmediate(fn, ...args), 0) : frameClockSetTimeout(fn, ms, ...args)

export function App() {
  const ctx = require.context(
    './app',
    true,
    /^(?:\.\/)(?!(?:(?:(?:.*\+api)|(?:\+html)))\.[tj]sx?$).*(?:\.ios|\.web)?\.[tj]sx?$/,
    'sync'
  )
  return React.createElement(ExpoRoot, { context: ctx })
}

// Started by the native side (MailCheck.kt): an IMAP server announcing mail, the instant-notifications
// service and the 15-minute background schedule
AppRegistry.registerHeadlessTask('EveryBoxMailCheck', () => checkMailQuietly)

registerRootComponent(App)
