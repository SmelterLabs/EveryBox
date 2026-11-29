import React, { useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import * as Crypto from 'expo-crypto'
import { Eye, Shield } from 'lucide-react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'
import { buildEmailDocument, linkToOpen } from './emailDocument'

interface SandboxedEmailViewProps {
  html: string
  themeId: ThemeId
}

export const SandboxedEmailView: React.FC<SandboxedEmailViewProps> = ({ html, themeId }) => {
  const theme = getThemeTokens(themeId)
  const [allowImages, setAllowImages] = useState(false)
  const [height, setHeight] = useState(140)

  const { documentHtml, hadBlockedImages } = useMemo(
    () => buildEmailDocument(html, { allowRemoteImages: allowImages, nonce: Crypto.randomUUID(), theme }),
    [html, allowImages, theme]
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

      <WebView
        // Every URL must reach onShouldStartLoadWithRequest below. Any URL outside this list is
        // opened in another app by react-native-webview itself, with no tap, before the handler runs.
        originWhitelist={['*']}
        source={{ html: documentHtml }}
        style={[styles.webview, { height }]}
        scrollEnabled={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        // Only the document's own nonce script runs; it reports the height and hands over taps.
        javaScriptEnabled
        setSupportMultipleWindows={false}
        onMessage={(e) => {
          const message: { height?: number; link?: string } = JSON.parse(e.nativeEvent.data)
          if (typeof message.link === 'string') {
            const url = linkToOpen(message.link)
            if (url) void Linking.openURL(url)
          } else if (typeof message.height === 'number' && message.height > 40) {
            setHeight(Math.min(message.height + 16, 4000))
          }
        }}
        // The reader never leaves the document it was given. Android loads that document without
        // asking, so nothing here is allowed except a blank page.
        onShouldStartLoadWithRequest={(req) => req.url === 'about:blank'}
      />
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
  webview: {
    width: '100%',
    backgroundColor: 'transparent'
  }
})
