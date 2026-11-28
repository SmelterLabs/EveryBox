import React, { useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { Eye, Shield } from 'lucide-react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'

interface SandboxedEmailViewProps {
  html: string
  themeId: ThemeId
}

function sanitizeEmailHtml(rawHtml: string, allowRemoteImages: boolean): {
  html: string
  hadBlockedImages: boolean
} {
  let hadBlockedImages = false
  let clean = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, 'blocked:')

  if (!allowRemoteImages) {
    clean = clean.replace(/<img\b([^>]*?)src\s*=\s*(["'])(https?:\/\/[^"']+)\2([^>]*)>/gi, () => {
      hadBlockedImages = true
      return ''
    })
  }

  return { html: clean, hadBlockedImages }
}

export const SandboxedEmailView: React.FC<SandboxedEmailViewProps> = ({ html, themeId }) => {
  const theme = getThemeTokens(themeId)
  const [allowImages, setAllowImages] = useState(false)
  const [height, setHeight] = useState(140)

  const { documentHtml, hadBlockedImages } = useMemo(() => {
    const { html: sanitized, hadBlockedImages: blocked } = sanitizeEmailHtml(html, allowImages)
    const imgSrc = allowImages ? 'data: cid: https: http:' : 'data: cid:'
    const doc = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=2.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src data:;" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: ${theme.textPrimary};
    font-family: -apple-system, Roboto, "Segoe UI", sans-serif;
    font-size: 15px;
    line-height: 1.55;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  a { color: ${theme.accentText}; text-decoration: underline; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  table { max-width: 100% !important; width: auto !important; }
  pre, code { white-space: pre-wrap; font-family: monospace; font-size: 13px; }
  blockquote {
    margin: 8px 0;
    padding-left: 10px;
    border-left: 2px solid ${theme.borderStrong};
    color: ${theme.textSecondary};
  }
</style>
</head>
<body>
<div id="eb-root">${sanitized}</div>
</body>
</html>`
    return { documentHtml: doc, hadBlockedImages: blocked }
  }, [html, allowImages, theme])

  const heightScript = `
    (function() {
      function sendHeight() {
        var el = document.getElementById('eb-root');
        var h = Math.max(el ? el.scrollHeight : 0, document.body.scrollHeight, 60);
        window.ReactNativeWebView && window.ReactNativeWebView.postMessage(String(h));
      }
      sendHeight();
      setTimeout(sendHeight, 250);
      setTimeout(sendHeight, 800);
    })();
    true;
  `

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
        originWhitelist={['about:blank', 'data:*']}
        source={{ html: documentHtml }}
        style={[styles.webview, { height }]}
        scrollEnabled={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        javaScriptEnabled
        injectedJavaScript={heightScript}
        onMessage={(e) => {
          const parsed = Number.parseInt(e.nativeEvent.data, 10)
          if (Number.isFinite(parsed) && parsed > 40) {
            setHeight(Math.min(parsed + 16, 4000))
          }
        }}
        onShouldStartLoadWithRequest={(req) => {
          if (req.url === 'about:blank' || req.url.startsWith('data:')) {
            return true
          }
          if (req.url.startsWith('http://') || req.url.startsWith('https://') || req.url.startsWith('mailto:')) {
            void Linking.openURL(req.url)
          }
          return false
        }}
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
