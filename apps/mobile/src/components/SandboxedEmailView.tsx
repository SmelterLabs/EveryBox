import React, { useEffect, useMemo, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import * as Crypto from 'expo-crypto'
import { Eye, Moon, Shield, ShieldCheck, Sun } from 'lucide-react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'
import { buildEmailDocument, linkToOpen, resolveWebViewHeight } from './emailDocument'
import { normalizeTrustedSender, senderCanBeTrusted, shouldAllowRemoteImages } from '../data/composeLogic'
import { useExtrasStore } from '../store/useExtrasStore'
import { useMobileStore } from '../store/useMobileStore'

interface SandboxedEmailViewProps {
  html: string
  themeId: ThemeId
  /** Who the message is from; lets the person trust this sender's pictures from now on */
  senderEmail?: string
  senderName?: string
  /** Whether the receiving mail server vouched for the sender's domain */
  senderVerified?: boolean
  /** Where the message is filed; in Junk and Trash no sender is trusted */
  folderRole?: string
  /** Starts with the earlier mail quoted under a reply behind a button */
  hideQuoted?: boolean
}

export const SandboxedEmailView: React.FC<SandboxedEmailViewProps> = ({
  html,
  themeId,
  senderEmail,
  senderName,
  senderVerified,
  folderRole,
  hideQuoted = false
}) => {
  const theme = getThemeTokens(themeId)
  const blockRemoteImages = useExtrasStore((s) => s.blockRemoteImages)
  const trustedSenders = useExtrasStore((s) => s.trustedImageSenders)
  const trustImageSender = useExtrasStore((s) => s.trustImageSender)
  const ensureExtrasLoaded = useExtrasStore((s) => s.ensureLoaded)
  useEffect(() => ensureExtrasLoaded(), [ensureExtrasLoaded])
  const [shownOnce, setShownOnce] = useState(false)
  const [forceLightCanvas, setForceLightCanvas] = useState(false)
  const [height, setHeight] = useState(140)
  const [quotedFound, setQuotedFound] = useState(false)
  const [quotedShown, setQuotedShown] = useState(false)
  useEffect(() => {
    setShownOnce(false)
    setHeight(140)
    setQuotedFound(false)
    setQuotedShown(false)
  }, [html])
  // The first message shown after a start can come before the saved settings
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const settingsLoaded = useExtrasStore((s) => s.loadedFor) === (isDemoMode ? 'demo' : 'real')
  const allowImages = shouldAllowRemoteImages({
    settingsLoaded,
    blockRemoteImages,
    shownOnce,
    senderEmail,
    senderVerified,
    folderRole,
    trustedSenders
  })
  const canTrustSender =
    senderCanBeTrusted({ senderVerified, folderRole }) && Boolean(normalizeTrustedSender(senderEmail || ''))

  const { documentHtml, hadBlockedImages } = useMemo(
    () =>
      buildEmailDocument(html, {
        allowRemoteImages: allowImages,
        nonce: Crypto.randomUUID(),
        theme,
        forceLightCanvas,
        hideQuoted: hideQuoted && !quotedShown
      }),
    [html, allowImages, theme, forceLightCanvas, hideQuoted, quotedShown]
  )

  return (
    <View style={styles.wrap}>
      {hadBlockedImages && !allowImages && settingsLoaded && (
        <View
          style={[
            styles.imageBanner,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.bannerLeft}>
            <Shield size={14} color={theme.textMuted} />
            <Text style={[styles.bannerText, { color: theme.textSecondary }]}>
              Pictures in this message are hidden so the sender cannot tell you opened it.
            </Text>
          </View>
          <View style={styles.bannerActions}>
            <Pressable
              onPress={() => setShownOnce(true)}
              accessibilityRole="button"
              accessibilityLabel="Load images once for this message"
              style={[styles.showBtn, { backgroundColor: theme.accentSoft }]}
            >
              <Eye size={13} color={theme.accentText} />
              <Text style={[styles.showBtnText, { color: theme.accentText }]}>Load images</Text>
            </Pressable>
            {canTrustSender && (
              <Pressable
                onPress={() => trustImageSender(senderEmail || '')}
                accessibilityRole="button"
                accessibilityLabel={`Always load images from ${senderName || senderEmail}`}
                style={[styles.showBtn, { borderColor: theme.borderStrong, borderWidth: 1 }]}
              >
                <ShieldCheck size={13} color={theme.textPrimary} />
                <Text numberOfLines={1} style={[styles.showBtnText, { color: theme.textPrimary, flexShrink: 1 }]}>
                  Always load from this sender
                </Text>
              </Pressable>
            )}
          </View>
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
          mixedContentMode="never"
          onMessage={(e) => {
            try {
              const message = JSON.parse(e.nativeEvent.data) as { height?: number; link?: string; quoted?: boolean }
              if (typeof message.link === 'string') {
                const url = linkToOpen(message.link)
                if (url) void Linking.openURL(url)
              } else if (message.quoted === true) {
                setQuotedFound(true)
              } else if (typeof message.height === 'number') {
                setHeight((prev) => resolveWebViewHeight(prev, message.height!))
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
      {hideQuoted && quotedFound && (
        <Pressable
          onPress={() => setQuotedShown((shown) => !shown)}
          accessibilityRole="button"
          accessibilityState={{ expanded: quotedShown }}
          hitSlop={8}
          style={[styles.quotedBtn, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}
        >
          <Text style={[styles.canvasToggleText, { color: theme.textSecondary }]}>
            {quotedShown ? 'Hide quoted text' : 'Show quoted text'}
          </Text>
        </Pressable>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { marginTop: 10 },
  imageBanner: {
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
    gap: 8
  },
  bannerLeft: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  bannerText: { fontSize: 12.5, fontWeight: '500', flex: 1, lineHeight: 17 },
  bannerActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  showBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    minHeight: 36,
    borderRadius: 8,
    maxWidth: '100%'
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
  quotedBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1
  },
  canvasToggleText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  webviewContainer: {
    width: '100%',
    paddingBottom: 16
  },
  webview: {
    width: '100%',
    backgroundColor: 'transparent'
  }
})
