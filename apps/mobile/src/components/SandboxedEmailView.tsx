import React, { useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import * as Crypto from 'expo-crypto'
import { Eye, Moon, Shield, Sun } from 'lucide-react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'
import { buildEmailDocument, linkToOpen } from './emailDocument'

interface SandboxedEmailViewProps {
  html: string
  themeId: ThemeId
}

export const SandboxedEmailView: React.FC<SandboxedEmailViewProps> = ({ html, themeId }) => {
  const theme = getThemeTokens(themeId)
  const [allowImages, setAllowImages] = useState(false)
  const [forceLightCanvas, setForceLightCanvas] = useState(false)
  const [height, setHeight] = useState(140)

  const { documentHtml, hadBlockedImages } = useMemo(
    () =>
      buildEmailDocument(html, {
        allowRemoteImages: allowImages,
        nonce: Crypto.randomUUID(),
        theme,
        forceLightCanvas
      }),
    [html, allowImages, theme, forceLightCanvas]
  )

  return (
    <View style={styles.wrap}>
      {hadBlockedImages && !allowImages && (
        <View
          style={[
            styles.imageBanner,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.bannerLeft}>
            <Shield size={14} color={theme.textMuted} />
            <Text style={[styles.bannerText, { color: theme.textSecondary }]}>
              Remote images hidden for privacy
            </Text>
          </View>
          <Pressable
            onPress={() => setAllowImages(true)}
            style={[styles.showBtn, { backgroundColor: theme.accentSoft }]}
          >
            <Eye size={13} color={theme.accentText} />
            <Text style={[styles.showBtnText, { color: theme.accentText }]}>Show</Text>
          </Pressable>
        </View>
      )}

      {theme.isDark && (
        <View style={styles.canvasToggleRow}>
          <Pressable
            onPress={() => setForceLightCanvas((v) => !v)}
            accessibilityLabel={
              forceLightCanvas ? 'View message in dark mode' : 'View message on light background'
            }
            style={[
              styles.canvasTogglePill,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            {forceLightCanvas ? (
              <Moon size={12} color={theme.textSecondary} />
            ) : (
              <Sun size={12} color={theme.textSecondary} />
            )}
            <Text style={[styles.canvasToggleText, { color: theme.textSecondary }]}>
              {forceLightCanvas ? 'Dark mode' : 'Light background'}
            </Text>
          </Pressable>
        </View>
      )}

      <View
        style={[
          styles.webviewContainer,
          forceLightCanvas && theme.isDark
            ? { backgroundColor: '#FFFFFF', borderRadius: 10, overflow: 'hidden' }
            : undefined
        ]}
      >
        <WebView
          // Every URL must reach onShouldStartLoadWithRequest below. Any URL outside this list is
          // opened in another app by react-native-webview itself, with no tap, before the handler runs.
          originWhitelist={['*']}
          source={{ html: documentHtml }}
          style={[
            styles.webview,
            {
              height,
              backgroundColor: forceLightCanvas && theme.isDark ? '#FFFFFF' : 'transparent'
            }
          ]}
          scrollEnabled={false}
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          // Only the document's own nonce script runs; it reports the height and hands over taps.
          javaScriptEnabled
          setSupportMultipleWindows={false}
          onMessage={(e) => {
            try {
              const message = JSON.parse(e.nativeEvent.data) as { height?: number; link?: string }
              if (typeof message.link === 'string') {
                const url = linkToOpen(message.link)
                if (url) void Linking.openURL(url)
              } else if (typeof message.height === 'number' && message.height > 40) {
                setHeight(Math.min(message.height + 16, 24000))
              }
            } catch {
              // Ignore malformed postMessage payloads
            }
          }}
          // The reader never leaves the document it was given. Android loads that document without
          // asking, so nothing here is allowed except a blank page.
          onShouldStartLoadWithRequest={(req) => req.url === 'about:blank'}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { marginTop: 10 },
  imageBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8
  },
  bannerLeft: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 },
  bannerText: { fontSize: 12.5, fontWeight: '500' },
  showBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8
  },
  showBtnText: { fontSize: 12, fontWeight: '700' },
  canvasToggleRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginBottom: 6
  },
  canvasTogglePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1
  },
  canvasToggleText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  webviewContainer: {
    width: '100%'
  },
  webview: {
    width: '100%',
    backgroundColor: 'transparent'
  }
})
