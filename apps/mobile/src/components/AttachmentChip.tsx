import React, { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { AlertCircle, Paperclip, Share2 } from 'lucide-react-native'
import { stripHiddenCharacters, type EveryBoxThemeTokens } from '@everybox/shared'
import {
  downloadAttachment,
  openCachedAttachment,
  shareCachedAttachment,
  type AttachmentRef
} from '../data/attachmentFiles'

/**
 * One attached file in the reader. Tapping it brings the file onto the device and opens it in the
 * app that handles its type; the share button offers it to other apps instead.
 */
export const AttachmentChip: React.FC<{
  theme: EveryBoxThemeTokens
  attachment: AttachmentRef & { sizeLabel: string }
  /** Why the file cannot be opened here (demo mail, or an account that cannot fetch files); null when it can */
  unavailableReason: string | null
  onNotice: (message: string) => void
}> = ({ theme, attachment, unavailableReason, onNotice }) => {
  const [busy, setBusy] = useState<'open' | 'share' | null>(null)
  const [progress, setProgress] = useState(0)
  const [failed, setFailed] = useState<string | null>(null)

  const run = async (action: 'open' | 'share'): Promise<void> => {
    if (busy) return
    if (unavailableReason) {
      onNotice(unavailableReason)
      return
    }
    void Haptics.selectionAsync()
    setBusy(action)
    setProgress(0)
    setFailed(null)
    try {
      const file = await downloadAttachment(attachment, setProgress)
      if (action === 'open') await openCachedAttachment(file)
      else await shareCachedAttachment(file)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setFailed(message)
      onNotice(message)
    } finally {
      setBusy(null)
    }
  }

  const percent = Math.round(progress * 100)
  // A sender-written name could otherwise read backwards and pass for another type of file
  const name = stripHiddenCharacters(attachment.filename)
  return (
    <View
      style={[
        styles.chip,
        { backgroundColor: theme.bgElevated, borderColor: failed ? theme.danger : theme.borderSubtle }
      ]}
    >
      <Pressable
        onPress={() => void run('open')}
        disabled={Boolean(busy)}
        accessibilityRole="button"
        accessibilityLabel={`Open ${name}, ${attachment.sizeLabel}`}
        accessibilityState={{ busy: busy === 'open' }}
        style={({ pressed }) => [styles.main, { opacity: pressed ? 0.7 : 1 }]}
      >
        {failed ? <AlertCircle size={14} color={theme.danger} /> : <Paperclip size={14} color={theme.accentText} />}
        <Text numberOfLines={1} style={[styles.name, { color: theme.textPrimary }]}>
          {name}
        </Text>
        <Text style={[styles.size, { color: theme.textMuted }]}>
          {busy ? (percent > 0 && percent < 100 ? `${percent}%` : 'Getting…') : failed ? 'Tap to retry' : attachment.sizeLabel}
        </Text>
      </Pressable>
      <View style={[styles.divider, { backgroundColor: theme.borderSubtle }]} />
      <Pressable
        onPress={() => void run('share')}
        disabled={Boolean(busy)}
        accessibilityRole="button"
        accessibilityLabel={`Share ${name}`}
        hitSlop={6}
        style={({ pressed }) => [styles.share, { opacity: pressed ? 0.6 : 1 }]}
      >
        {busy ? <ActivityIndicator size="small" color={theme.accentText} /> : <Share2 size={15} color={theme.textSecondary} />}
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    borderRadius: 10,
    borderWidth: 1,
    overflow: 'hidden'
  },
  main: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingLeft: 11,
    paddingRight: 9,
    minHeight: 44,
    flexShrink: 1
  },
  name: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  size: { fontSize: 12 },
  divider: { width: 1, alignSelf: 'stretch' },
  share: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }
})
