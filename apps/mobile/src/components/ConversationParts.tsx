import React, { useMemo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronDown, ChevronRight, MessagesSquare, Paperclip, Trash2 } from 'lucide-react-native'
import { hexToRgba, mixHex, type EveryBoxThemeTokens } from '@everybox/shared'
import type { MobileThreadItem } from '../data/demoData'
import { messagePreview, PREVIEW_LINES } from '../data/messagePreview'
import { PlainTextBody } from './PlainTextBody'

type ThreadMessage = MobileThreadItem['messages'][number]

export const MessageAvatar: React.FC<{ initials: string; hue: string; size: number; theme: EveryBoxThemeTokens }> = ({
  initials,
  hue,
  size,
  theme
}) => (
  <View style={[styles.avatar, { width: size, height: size, backgroundColor: hexToRgba(hue, 0.2) }]}>
    <Text style={{ fontSize: size * 0.36, fontWeight: '700', color: mixHex(hue, theme.textPrimary, 0.55) }}>
      {initials}
    </Text>
  </View>
)

/** A stack of messages that takes one tile until it is opened. */
export const MessagePile: React.FC<{
  kind: 'older' | 'trash'
  messages: ThreadMessage[]
  open: boolean
  accountColor?: string
  theme: EveryBoxThemeTokens
  onToggle: () => void
}> = ({ kind, messages, open, accountColor, theme, onToggle }) => {
  const Icon = kind === 'trash' ? Trash2 : MessagesSquare
  const Chevron = open ? ChevronDown : ChevronRight
  const layer = { backgroundColor: theme.bgHover, borderColor: theme.borderStrong }
  const label = kind === 'trash' ? 'In Trash' : 'Older'
  return (
    <View style={styles.pile}>
      {messages.length > 2 && <View style={[styles.layer, styles.layerBack, layer]} />}
      {messages.length > 1 && <View style={[styles.layer, styles.layerMiddle, layer]} />}
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={`${label}, ${messages.length} ${messages.length === 1 ? 'message' : 'messages'}`}
        accessibilityState={{ expanded: open }}
        style={[
          styles.tile,
          {
            backgroundColor: open ? theme.bgSelected : theme.bgElevated,
            borderColor: open ? theme.accent : theme.borderStrong
          }
        ]}
      >
        <View style={styles.tileTop}>
          <Icon size={15} color={accountColor ?? theme.textSecondary} strokeWidth={2.1} />
          <Text style={[styles.tileLabel, { color: theme.textSecondary }]}>
            {label} <Text style={{ fontWeight: '500' }}>{messages.length}</Text>
          </Text>
          <Chevron size={15} color={theme.textSecondary} />
        </View>
        <Text numberOfLines={1} style={[styles.small, { color: theme.textMuted }]}>
          {messages[0].fromName}: {messages[0].snippet}
        </Text>
      </Pressable>
    </View>
  )
}

/** A message inside an open pile, until it is opened itself. */
export const PileRow: React.FC<{
  message: ThreadMessage
  hue: string
  first: boolean
  theme: EveryBoxThemeTokens
  onOpen: () => void
}> = ({ message, hue, first, theme, onOpen }) => (
  <Pressable
    onPress={onOpen}
    accessibilityRole="button"
    accessibilityState={{ expanded: false }}
    android_ripple={{ color: theme.bgHover }}
    style={[styles.row, { borderTopColor: theme.borderSubtle, borderTopWidth: first ? 0 : 1 }]}
  >
    <MessageAvatar initials={message.initials} hue={hue} size={28} theme={theme} />
    <View style={styles.rowText}>
      <View style={styles.rowTop}>
        <Text numberOfLines={1} style={[styles.rowName, { color: theme.textPrimary }]}>
          {message.fromName}
        </Text>
        {Boolean(message.attachments?.length || message.attachment) && <Paperclip size={12} color={theme.textMuted} />}
        <Text style={[styles.small, { color: theme.textMuted }]}>{message.dateLabel}</Text>
      </View>
      <Text numberOfLines={1} style={[styles.small, { color: theme.textMuted }]}>
        {message.snippet}
      </Text>
    </View>
  </Pressable>
)

/** An earlier message as its first lines of text, which opens the message itself when there is more. */
export const MessagePreview: React.FC<{
  message: ThreadMessage
  previous?: ThreadMessage
  theme: EveryBoxThemeTokens
  onOpen: () => void
}> = ({ message, previous, theme, onOpen }) => {
  const { text, hasMore } = useMemo(() => messagePreview(message, previous), [message, previous])
  const style = [styles.preview, { color: theme.textPrimary }]
  if (!hasMore) return <PlainTextBody body={text} style={style} linkColor={theme.accentText} />
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityHint="Shows the whole email">
      <Text numberOfLines={PREVIEW_LINES} style={style}>
        {text}
      </Text>
      <Text style={[styles.more, { color: theme.accentText }]}>Show more</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  avatar: { borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  pile: { flex: 1, minWidth: 0, maxWidth: 330, marginBottom: 9 },
  layer: {
    position: 'absolute',
    height: 20,
    borderWidth: 1,
    borderBottomLeftRadius: 12,
    borderBottomRightRadius: 12
  },
  layerMiddle: { left: 7, right: 7, bottom: -4 },
  layerBack: { left: 14, right: 14, bottom: -8 },
  tile: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, minHeight: 56, gap: 2 },
  tileTop: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  tileLabel: { flex: 1, fontSize: 13, fontWeight: '700' },
  small: { fontSize: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 8, minHeight: 52 },
  rowText: { flex: 1, minWidth: 0 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowName: { flex: 1, fontSize: 13, fontWeight: '700' },
  preview: { fontSize: 14.5, lineHeight: 21 },
  more: { fontSize: 13, fontWeight: '600', paddingTop: 6, paddingBottom: 2 }
})
