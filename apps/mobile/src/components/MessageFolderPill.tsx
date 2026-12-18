import React from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { Archive, Folder as FolderIcon, Inbox, Send, ShieldAlert, Trash2 } from 'lucide-react-native'
import { getThemeTokens, type ThemeId } from '@everybox/shared'
import type { MessageFolderIndicator } from '@everybox/shared'

/**
 * Quiet note on a message of an open conversation that sits in another folder than the one being
 * viewed, matching the desktop reader. The caller decides whether a message gets one
 * (`messageFolderPill`); this only draws it.
 */
export const MessageFolderPill: React.FC<{ indicator: MessageFolderIndicator; themeId: ThemeId }> = ({
  indicator,
  themeId
}) => {
  const theme = getThemeTokens(themeId)
  const Icon =
    indicator.role === 'inbox'
      ? Inbox
      : indicator.role === 'sent'
        ? Send
        : indicator.role === 'archive'
          ? Archive
          : indicator.role === 'trash'
            ? Trash2
            : indicator.role === 'junk'
              ? ShieldAlert
              : FolderIcon

  return (
    <View
      accessible
      accessibilityLabel={indicator.tooltip}
      style={[styles.pill, { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }]}
    >
      <Icon size={11} color={theme.textMuted} strokeWidth={2.1} />
      <Text numberOfLines={1} style={[styles.label, { color: theme.textMuted }]}>
        {indicator.label}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 150,
    flexShrink: 0,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2.5
  },
  label: {
    fontSize: 11,
    fontWeight: '500',
    flexShrink: 1
  }
})
