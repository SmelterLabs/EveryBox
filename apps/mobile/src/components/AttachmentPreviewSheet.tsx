import React, { useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { WebView } from 'react-native-webview'
import * as Haptics from 'expo-haptics'
import * as Sharing from 'expo-sharing'
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileImage,
  FileText,
  Paperclip,
  RefreshCw,
  Share2,
  ShieldAlert,
  X
} from 'lucide-react-native'
import { getThemeTokens, hexToRgba, type ThemeId } from '@everybox/shared'
import {
  openAttachmentExternally,
  saveAttachmentToDownloads
} from '../../modules/everybox-mail-native/src'
import {
  buildSandboxedPdfPreviewHtml,
  buildSandboxedTextPreviewHtml,
  extractFileExtension,
  getPreviewKind,
  isSafeToOpenDirectly
} from '../attachments/attachmentSecurity'
import {
  ensureAttachmentCached,
  readLocalAttachmentBase64,
  readLocalAttachmentUtf8
} from '../attachments/attachmentStore'

export interface PreviewableAttachment {
  id: string
  filename: string
  sizeLabel: string
  sizeBytes?: number
  mimeType?: string
  localPath?: string | null
  cacheState?: 'remote' | 'downloading' | 'cached' | 'error'
}

interface AttachmentPreviewSheetProps {
  visible: boolean
  themeId: ThemeId
  isDemoMode: boolean
  attachments: PreviewableAttachment[]
  initialIndex: number
  forwardIncludedMap: Record<string, boolean>
  onToggleForwardIncluded: (attachmentId: string, included: boolean) => void
  onAttachmentCached?: (attachmentId: string, localPath: string, sizeBytes: number) => void
  onToast: (message: string) => void
  onClose: () => void
}

function toFileUri(path: string): string {
  if (path.startsWith('file://') || path.startsWith('content://') || path.startsWith('data:')) {
    return path
  }
  return `file://${path}`
}

export const AttachmentPreviewSheet: React.FC<AttachmentPreviewSheetProps> = ({
  visible,
  themeId,
  isDemoMode,
  attachments,
  initialIndex,
  forwardIncludedMap,
  onToggleForwardIncluded,
  onAttachmentCached,
  onToast,
  onClose
}) => {
  const theme = getThemeTokens(themeId)
  const insets = useSafeAreaInsets()
  const [selectedIndex, setSelectedIndex] = useState(initialIndex)
  const [downloading, setDownloading] = useState(false)
  const [progressPct, setProgressPct] = useState(0)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [localUri, setLocalUri] = useState<string | null>(null)
  const [sandboxHtml, setSandboxHtml] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)

  useEffect(() => {
    if (visible) {
      const clamped = Math.max(0, Math.min(initialIndex, Math.max(0, attachments.length - 1)))
      setSelectedIndex(clamped)
    }
  }, [visible, initialIndex, attachments.length])

  const activeAtt = attachments[selectedIndex] ?? attachments[0]
  const previewKind = useMemo(
    () => (activeAtt ? getPreviewKind(activeAtt.filename, activeAtt.mimeType) : 'unsupported'),
    [activeAtt]
  )
  const canOpen = useMemo(
    () => (activeAtt ? isSafeToOpenDirectly(activeAtt.filename, activeAtt.mimeType) : false),
    [activeAtt]
  )
  const extLabel = useMemo(() => {
    if (!activeAtt) return 'FILE'
    const ext = extractFileExtension(activeAtt.filename).replace('.', '').toUpperCase()
    return ext || 'FILE'
  }, [activeAtt])

  const loadActiveAttachment = async (att: PreviewableAttachment, cancelledRef: { current: boolean }) => {
    setErrorMsg(null)
    setSandboxHtml(null)
    setLocalUri(att.localPath ? toFileUri(att.localPath) : null)

    if (isDemoMode) {
      setDownloading(false)
      setProgressPct(100)
      return
    }

    setDownloading(true)
    setProgressPct(att.cacheState === 'cached' ? 100 : 15)
    try {
      const result = await ensureAttachmentCached(att.id, {
        onProgress: (pct) => {
          if (!cancelledRef.current) setProgressPct(pct)
        }
      })
      if (cancelledRef.current) return
      const uri = toFileUri(result.localPath)
      setLocalUri(uri)
      onAttachmentCached?.(att.id, result.localPath, result.sizeBytes)

      const kind = getPreviewKind(att.filename, att.mimeType)
      if (kind === 'pdf') {
        const b64 = await readLocalAttachmentBase64(result.localPath)
        if (!cancelledRef.current) {
          setSandboxHtml(
            buildSandboxedPdfPreviewHtml(b64, {
              filename: att.filename,
              isDark: theme.isDark
            })
          )
        }
      } else if (kind === 'text') {
        const text = await readLocalAttachmentUtf8(result.localPath)
        if (!cancelledRef.current) {
          setSandboxHtml(
            buildSandboxedTextPreviewHtml(text, {
              filename: att.filename,
              isDark: theme.isDark
            })
          )
        }
      }
    } catch (err) {
      if (!cancelledRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not download attachment.')
      }
    } finally {
      if (!cancelledRef.current) setDownloading(false)
    }
  }

  useEffect(() => {
    if (!visible || !activeAtt) return
    const cancelledRef = { current: false }
    void loadActiveAttachment(activeAtt, cancelledRef)
    return () => {
      cancelledRef.current = true
    }
  }, [visible, activeAtt?.id, isDemoMode, theme.isDark])

  if (!visible || !activeAtt) return null

  const isCachedOffline = isDemoMode || Boolean(localUri) || activeAtt.cacheState === 'cached'
  const includeWhenForwarding = forwardIncludedMap[activeAtt.id] !== false

  const handleOpenExternal = async () => {
    void Haptics.selectionAsync()
    if (!canOpen) {
      onToast(`Files of type .${extLabel.toLowerCase()} cannot be opened directly from email.`)
      return
    }
    if (isDemoMode) {
      onToast(`Opening ${activeAtt.filename} in system viewer`)
      return
    }
    if (!localUri) {
      onToast('Download the attachment first before opening.')
      return
    }
    setActionBusy(true)
    try {
      const res = await openAttachmentExternally(
        localUri,
        activeAtt.mimeType || 'application/octet-stream'
      )
      if (!res.ok) {
        onToast(res.error || 'No compatible app found to open this file.')
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not open attachment.')
    } finally {
      setActionBusy(false)
    }
  }

  const handleSave = async () => {
    void Haptics.selectionAsync()
    if (isDemoMode) {
      onToast(`Saved ${activeAtt.filename} to Downloads`)
      return
    }
    if (!localUri) {
      onToast('Download the attachment first before saving.')
      return
    }
    setActionBusy(true)
    try {
      const res = await saveAttachmentToDownloads(
        localUri,
        activeAtt.filename,
        activeAtt.mimeType || 'application/octet-stream'
      )
      if (res.ok) {
        onToast(`Saved ${activeAtt.filename} to Downloads`)
      } else {
        onToast(res.error || 'Could not save attachment.')
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save attachment.')
    } finally {
      setActionBusy(false)
    }
  }

  const handleShare = async () => {
    void Haptics.selectionAsync()
    if (isDemoMode) {
      onToast(`Ready to share ${activeAtt.filename}`)
      return
    }
    if (!localUri) {
      onToast('Download the attachment first before sharing.')
      return
    }
    setActionBusy(true)
    try {
      const available = await Sharing.isAvailableAsync()
      if (!available) {
        onToast('System sharing is unavailable on this device.')
        return
      }
      await Sharing.shareAsync(localUri, {
        mimeType: activeAtt.mimeType || 'application/octet-stream',
        dialogTitle: `Share ${activeAtt.filename}`
      })
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not share attachment.')
    } finally {
      setActionBusy(false)
    }
  }

  const renderFileIcon = (kind: ReturnType<typeof getPreviewKind>, color: string, size = 20) => {
    if (kind === 'blocked') return <ShieldAlert size={size} color={theme.danger} />
    if (kind === 'image') return <FileImage size={size} color={color} />
    if (kind === 'pdf' || kind === 'text') return <FileText size={size} color={color} />
    return <Paperclip size={size} color={color} />
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable style={styles.scrim} onPress={onClose} accessibilityLabel="Dismiss preview" />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: theme.bgElevated,
              borderColor: theme.borderStrong,
              paddingBottom: Math.max(18, insets.bottom + 10)
            }
          ]}
        >
          {/* Drag handle */}
          <View style={styles.handleWrap}>
            <View style={[styles.handle, { backgroundColor: theme.textMuted }]} />
          </View>

          {/* Header row */}
          <View style={styles.headerRow}>
            <View style={styles.headerLeft}>
              <View
                style={[
                  styles.fileIconBox,
                  { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
                ]}
              >
                {renderFileIcon(previewKind, theme.accentText, 22)}
              </View>
              <View style={styles.headerMeta}>
                <Text numberOfLines={1} style={[styles.headerFilename, { color: theme.textPrimary }]}>
                  {activeAtt.filename}
                </Text>
                <View style={styles.statusRow}>
                  <Text style={[styles.statusSize, { color: theme.textSecondary }]}>
                    {activeAtt.sizeLabel}
                  </Text>
                  <Text style={[styles.statusDot, { color: theme.textMuted }]}>·</Text>
                  {downloading ? (
                    <Text style={[styles.statusOffline, { color: theme.accentText }]}>
                      Downloading {progressPct}%
                    </Text>
                  ) : isCachedOffline ? (
                    <>
                      <CheckCircle2 size={13} color={theme.success} />
                      <Text style={[styles.statusOffline, { color: theme.success }]}>
                        Available offline
                      </Text>
                    </>
                  ) : (
                    <Text style={[styles.statusOffline, { color: theme.textMuted }]}>
                      Not downloaded
                    </Text>
                  )}
                </View>
              </View>
            </View>
            <Pressable
              onPress={onClose}
              accessibilityLabel="Close attachment preview"
              style={styles.closeBtn}
            >
              <X size={21} color={theme.textSecondary} />
            </Pressable>
          </View>

          {/* Horizontal File Switcher Strip */}
          {attachments.length > 1 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.switcherRow}
              style={styles.switcherScroll}
            >
              {attachments.map((att, idx) => {
                const active = idx === selectedIndex
                const kind = getPreviewKind(att.filename, att.mimeType)
                return (
                  <Pressable
                    key={att.id}
                    onPress={() => {
                      void Haptics.selectionAsync()
                      setSelectedIndex(idx)
                    }}
                    style={[
                      styles.filePill,
                      {
                        backgroundColor: active
                          ? hexToRgba(theme.accent, 0.16)
                          : theme.bgMain,
                        borderColor: active ? theme.accent : theme.borderSubtle
                      }
                    ]}
                  >
                    {renderFileIcon(kind, active ? theme.accentText : theme.textSecondary, 15)}
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.filePillText,
                        { color: active ? theme.accentText : theme.textSecondary }
                      ]}
                    >
                      {att.filename} ({idx + 1}/{attachments.length})
                    </Text>
                  </Pressable>
                )
              })}
            </ScrollView>
          )}

          {/* Central Inline Sandboxed Preview Viewport */}
          <View style={styles.viewportOuter}>
            <View
              style={[
                styles.viewportInner,
                { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
              ]}
            >
              {downloading ? (
                <View style={styles.centeredState}>
                  <ActivityIndicator size="large" color={theme.accent} />
                  <Text style={[styles.stateTitle, { color: theme.textPrimary }]}>
                    Downloading attachment…
                  </Text>
                  <View style={[styles.progressTrack, { backgroundColor: theme.bgElevated }]}>
                    <View
                      style={[
                        styles.progressFill,
                        { backgroundColor: theme.accent, width: `${Math.max(8, progressPct)}%` }
                      ]}
                    />
                  </View>
                  <Text style={[styles.stateSubtitle, { color: theme.textMuted }]}>
                    {progressPct}% · {activeAtt.sizeLabel}
                  </Text>
                </View>
              ) : errorMsg ? (
                <View style={styles.centeredState}>
                  <ShieldAlert size={30} color={theme.danger} />
                  <Text style={[styles.stateTitle, { color: theme.textPrimary }]}>
                    Download failed
                  </Text>
                  <Text style={[styles.stateSubtitle, { color: theme.textMuted }]}>{errorMsg}</Text>
                  <Pressable
                    onPress={() => void loadActiveAttachment(activeAtt, { current: false })}
                    style={[styles.retryBtn, { backgroundColor: theme.accentSoft }]}
                  >
                    <RefreshCw size={15} color={theme.accentText} />
                    <Text style={[styles.retryText, { color: theme.accentText }]}>Retry</Text>
                  </Pressable>
                </View>
              ) : previewKind === 'blocked' ? (
                <View style={styles.centeredState}>
                  <ShieldAlert size={32} color={theme.danger} />
                  <Text style={[styles.stateTitle, { color: theme.textPrimary }]}>
                    Unsafe file type blocked
                  </Text>
                  <Text style={[styles.stateSubtitle, { color: theme.textMuted }]}>
                    For your safety, {extLabel} files are never previewed or executed directly from
                    email. You can still save or share the file manually if you trust the sender.
                  </Text>
                </View>
              ) : isDemoMode ? (
                <View style={[styles.demoCard, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}>
                  <View style={styles.demoCardHeader}>
                    <Text style={[styles.demoEyebrow, { color: theme.accentText }]}>
                      OFFLINE PREVIEW
                    </Text>
                    <Text style={[styles.demoTitle, { color: theme.textPrimary }]}>
                      {activeAtt.filename}
                    </Text>
                  </View>
                  <Text style={[styles.demoBody, { color: theme.textSecondary }]}>
                    Cached locally in EveryBox sandboxed viewer (scripts disabled). Ready to view
                    offline, save to Downloads, share via Android FileProvider, or include when
                    forwarding.
                  </Text>
                </View>
              ) : previewKind === 'image' && localUri ? (
                <Image source={{ uri: localUri }} style={styles.imagePreview} resizeMode="contain" />
              ) : (previewKind === 'pdf' || previewKind === 'text') && sandboxHtml ? (
                <WebView
                  source={{ html: sandboxHtml }}
                  style={styles.webview}
                  originWhitelist={['about:blank', 'data:*']}
                  javaScriptEnabled={false}
                  domStorageEnabled={false}
                  allowFileAccess={false}
                  allowUniversalAccessFromFileURLs={false}
                  setSupportMultipleWindows={false}
                  onShouldStartLoadWithRequest={(req) => req.url === 'about:blank'}
                />
              ) : (
                <View style={styles.centeredState}>
                  {renderFileIcon(previewKind, theme.accentText, 32)}
                  <Text style={[styles.stateTitle, { color: theme.textPrimary }]}>
                    {activeAtt.filename}
                  </Text>
                  <Text style={[styles.stateSubtitle, { color: theme.textMuted }]}>
                    Cached offline ({activeAtt.sizeLabel}). Use Open in App, Save, or Share below.
                  </Text>
                </View>
              )}

              {/* Floating badge pill at bottom right */}
              {!downloading && !errorMsg && (
                <View
                  style={[
                    styles.pagePill,
                    { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
                  ]}
                >
                  <Text style={[styles.pagePillText, { color: theme.textPrimary }]}>
                    {previewKind === 'pdf'
                      ? 'PDF · Sandboxed'
                      : previewKind === 'image'
                        ? `100% · ${extLabel}`
                        : extLabel}
                  </Text>
                </View>
              )}
            </View>
          </View>

          {/* Bottom Action Bar & Forwarding Toggle */}
          <View style={styles.footer}>
            <View style={styles.actionRow}>
              <Pressable
                disabled={actionBusy || downloading || !canOpen}
                onPress={() => void handleOpenExternal()}
                style={[
                  styles.primaryActionBtn,
                  {
                    backgroundColor: canOpen ? theme.accentBtn : theme.bgMain,
                    opacity: actionBusy || downloading || !canOpen ? 0.5 : 1
                  }
                ]}
              >
                <ExternalLink size={16} color={canOpen ? theme.onPrimary : theme.textMuted} />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.actionText,
                    { color: canOpen ? theme.onPrimary : theme.textMuted }
                  ]}
                >
                  Open in App
                </Text>
              </Pressable>

              <Pressable
                disabled={actionBusy || downloading}
                onPress={() => void handleSave()}
                style={[
                  styles.secondaryActionBtn,
                  {
                    borderColor: theme.borderStrong,
                    opacity: actionBusy || downloading ? 0.5 : 1
                  }
                ]}
              >
                <Download size={16} color={theme.textPrimary} />
                <Text style={[styles.actionText, { color: theme.textPrimary }]}>Save</Text>
              </Pressable>

              <Pressable
                disabled={actionBusy || downloading}
                onPress={() => void handleShare()}
                style={[
                  styles.secondaryActionBtn,
                  {
                    borderColor: theme.borderStrong,
                    opacity: actionBusy || downloading ? 0.5 : 1
                  }
                ]}
              >
                <Share2 size={16} color={theme.textPrimary} />
                <Text style={[styles.actionText, { color: theme.textPrimary }]}>Share</Text>
              </Pressable>
            </View>

            <View style={styles.forwardRow}>
              <Text style={[styles.forwardLabel, { color: theme.textSecondary }]}>
                Include when forwarding
              </Text>
              <Switch
                value={includeWhenForwarding}
                onValueChange={(next) => {
                  void Haptics.selectionAsync()
                  onToggleForwardIncluded(activeAtt.id, next)
                }}
                trackColor={{ false: theme.borderStrong, true: theme.accent }}
                thumbColor="#ffffff"
              />
            </View>
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(10, 14, 23, 0.62)'
  },
  scrim: {
    flex: 1
  },
  sheet: {
    height: '78%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    overflow: 'hidden'
  },
  handleWrap: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 6
  },
  handle: {
    width: 34,
    height: 4,
    borderRadius: 999,
    opacity: 0.6
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 6,
    gap: 10
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minWidth: 0
  },
  fileIconBox: {
    width: 40,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  headerMeta: {
    flex: 1,
    minWidth: 0
  },
  headerFilename: {
    fontSize: 15.5,
    fontWeight: '600'
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 2
  },
  statusSize: {
    fontSize: 12,
    fontWeight: '500'
  },
  statusDot: {
    fontSize: 12
  },
  statusOffline: {
    fontSize: 12,
    fontWeight: '500'
  },
  closeBtn: {
    width: 40,
    height: 40,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  switcherScroll: {
    maxHeight: 46,
    flexGrow: 0
  },
  switcherRow: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    gap: 8,
    alignItems: 'center'
  },
  filePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: 1,
    maxWidth: 230
  },
  filePillText: {
    fontSize: 12.5,
    fontWeight: '500'
  },
  viewportOuter: {
    flex: 1,
    paddingHorizontal: 16,
    paddingVertical: 8
  },
  viewportInner: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
    position: 'relative'
  },
  imagePreview: {
    width: '100%',
    height: '100%'
  },
  webview: {
    flex: 1,
    backgroundColor: 'transparent'
  },
  centeredState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 10
  },
  stateTitle: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center'
  },
  stateSubtitle: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center'
  },
  progressTrack: {
    width: '72%',
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
    marginTop: 4
  },
  progressFill: {
    height: '100%',
    borderRadius: 999
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
    marginTop: 4
  },
  retryText: {
    fontSize: 13.5,
    fontWeight: '600'
  },
  demoCard: {
    margin: 14,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10
  },
  demoCardHeader: {
    gap: 4
  },
  demoEyebrow: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8
  },
  demoTitle: {
    fontSize: 16,
    fontWeight: '600'
  },
  demoBody: {
    fontSize: 13.5,
    lineHeight: 20
  },
  pagePill: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1
  },
  pagePillText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 6,
    gap: 10
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10
  },
  primaryActionBtn: {
    flex: 1.25,
    height: 48,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 8
  },
  secondaryActionBtn: {
    flex: 1,
    height: 48,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 8
  },
  actionText: {
    fontSize: 13.5,
    fontWeight: '600'
  },
  forwardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2
  },
  forwardLabel: {
    fontSize: 13.5,
    fontWeight: '500'
  }
})
