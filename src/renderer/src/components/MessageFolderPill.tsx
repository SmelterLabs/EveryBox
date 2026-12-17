import React from 'react'
import { Archive, Folder as FolderIcon, Inbox, Send, ShieldAlert, Trash2 } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { getMessageFolderIndicator } from '../utils/messageFolder'
import type { Message } from '../../../shared/types'

/**
 * Quiet note on a message of an open conversation that sits in another folder than the one
 * being viewed. Renders nothing for a message in the viewed folder, a draft, or a
 * conversation of one message.
 */
export const MessageFolderPill: React.FC<{
  message: Message
  /** Number of messages in the open conversation. */
  messageCount: number
  className?: string
}> = ({ message, messageCount, className = '' }) => {
  const activeMailbox = useAppStore((s) => s.activeMailbox)
  const activeFolderName = useAppStore((s) => s.activeFolderName)
  const searchActive = useAppStore((s) => Boolean(s.parsedSearch))
  const provider = useAppStore((s) => s.accounts.find((a) => a.id === message.accountId)?.provider)

  const indicator = getMessageFolderIndicator(
    message,
    messageCount,
    { activeMailbox, activeFolderName, searchActive },
    provider
  )
  if (!indicator) return null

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
    <span
      data-message-folder-pill="true"
      className={`inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] font-normal leading-none ${className}`}
      style={{
        background: 'var(--bg-elevated)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-muted)'
      }}
      title={indicator.tooltip}
      aria-label={indicator.tooltip}
    >
      <Icon size={10} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{indicator.label}</span>
    </span>
  )
}
