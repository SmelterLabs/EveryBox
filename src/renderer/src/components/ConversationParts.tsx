import React, { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, MessagesSquare, Paperclip, Trash2 } from 'lucide-react'
import { regionLocale } from '../../../shared/region'
import type { EmailAddress, Message } from '../../../shared/types'
import { EmailHtmlBody } from './EmailHtmlBody'
import { MessageFolderPill } from './MessageFolderPill'

// Blue is left out: it marks the person's own messages
const PERSON_HUES = ['#8b5cf6', '#0d9488', '#db2777', '#b45309', '#4d7c0f', '#c2410c', '#0891b2', '#9333ea']

/** A color for everyone in a conversation (oldest first), by address. Someone new never changes the others'. */
export function personHues(messages: Message[], isOwn: (m: Message) => boolean): Map<string, string> {
  const hues = new Map<string, string>()
  for (const m of messages) {
    const email = m.from.email.toLowerCase()
    if (!hues.has(email) && !isOwn(m)) hues.set(email, PERSON_HUES[hues.size % PERSON_HUES.length])
  }
  return hues
}

export const PersonAvatar: React.FC<{ person: EmailAddress; hue?: string; className: string }> = ({
  person,
  hue = 'var(--accent)',
  className
}) => (
  <div
    aria-hidden="true"
    className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${className}`}
    style={{
      background: `color-mix(in srgb, ${hue} 20%, var(--bg-main))`,
      color: `color-mix(in srgb, ${hue} 55%, var(--text-primary))`
    }}
  >
    {(person.name || person.email).slice(0, 2).toUpperCase()}
  </div>
)

export const messageDate = (date: number): string =>
  new Date(date).toLocaleString(regionLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** A stack of messages that takes one tile until it is opened. */
export const MessagePile: React.FC<{
  kind: 'older' | 'trash'
  messages: Message[]
  open: boolean
  accountColor?: string
  onToggle: () => void
}> = ({ kind, messages, open, accountColor, onToggle }) => {
  const Icon = kind === 'trash' ? Trash2 : MessagesSquare
  const Chevron = open ? ChevronDown : ChevronRight
  const [newest] = messages
  const layer = 'absolute h-5 rounded-b-xl border'
  return (
    <div className="relative isolate mb-2 min-w-0 flex-1 basis-[210px] @[680px]:max-w-[330px]">
      {messages.length > 2 && (
        <div
          className={`${layer} inset-x-3.5 -bottom-2 -z-20`}
          style={{ background: 'var(--bg-hover)', borderColor: 'var(--border-strong)' }}
        />
      )}
      {messages.length > 1 && (
        <div
          className={`${layer} inset-x-[7px] -bottom-1 -z-10`}
          style={{ background: 'var(--bg-hover)', borderColor: 'var(--border-strong)' }}
        />
      )}
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        data-message-pile={kind}
        className={`block w-full rounded-xl border px-3 py-2 text-left text-[12px] transition-colors ${
          open ? 'bg-[var(--bg-selected)]' : 'bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)]'
        }`}
        style={{ borderColor: open ? 'var(--accent)' : 'var(--border-strong)', color: 'var(--text-secondary)' }}
      >
        <span className="flex items-center gap-2">
          <Icon size={14} className="shrink-0" style={{ color: accountColor }} />
          <span className="font-semibold">{kind === 'trash' ? 'In Trash' : 'Older'}</span>
          <span className="tabular-nums">{messages.length}</span>
          <Chevron size={14} className="ml-auto shrink-0" />
        </span>
        <span className="mt-0.5 block truncate" style={{ color: 'var(--text-muted)' }}>
          {newest.from.name || newest.from.email}: {newest.snippet || newest.bodyText.slice(0, 120)}
        </span>
      </button>
    </div>
  )
}

/** One line for a message inside an open pile. */
export const PileRow: React.FC<{ message: Message; messageCount: number; hue?: string; onOpen: () => void }> = ({
  message,
  messageCount,
  hue,
  onOpen
}) => (
  <button
    type="button"
    onClick={onOpen}
    aria-expanded={false}
    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
  >
    <PersonAvatar person={message.from} hue={hue} className="h-6 w-6 text-[10px]" />
    <span className="w-[118px] shrink-0 truncate font-semibold">{message.from.name || message.from.email}</span>
    <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-muted)' }}>
      {message.snippet || message.bodyText.slice(0, 120)}
    </span>
    <span className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
      {message.hasAttachments && <Paperclip size={12} aria-label="Has an attachment" />}
      <MessageFolderPill message={message} messageCount={messageCount} />
      {messageDate(message.date)}
    </span>
  </button>
)

// About six lines of text. A little over is shown whole rather than cut for one more line.
const PREVIEW_HEIGHT = 136
const PREVIEW_SLACK = 40

/** The body of an earlier message: its start, without quoted mail or a repeated signature, until "Show more". */
export const EarlierMessageBody: React.FC<
  Omit<React.ComponentProps<typeof EmailHtmlBody>, 'brief' | 'showEnding' | 'onEndingFound'> & {
    full: boolean
    onFullChange: (full: boolean) => void
  }
> = ({ full, onFullChange, ...body }) => {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [isLong, setIsLong] = useState(false)
  const [hasEnding, setHasEnding] = useState(false)

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setIsLong(content.offsetHeight > PREVIEW_HEIGHT + PREVIEW_SLACK))
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  const cut = isLong && !full
  return (
    <>
      <div
        className={cut ? 'relative overflow-hidden print:!max-h-none' : 'relative'}
        style={cut ? { maxHeight: PREVIEW_HEIGHT } : undefined}
        // Reaching a link in the hidden part has to show it
        onFocus={cut ? () => onFullChange(true) : undefined}
      >
        <div ref={contentRef} className="flow-root">
          <EmailHtmlBody {...body} brief showEnding={full} onEndingFound={setHasEnding} />
        </div>
        {cut && (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 print:hidden"
            style={{ background: 'linear-gradient(transparent, var(--bg-main))' }}
          />
        )}
      </div>
      {(isLong || hasEnding) && (
        <button
          type="button"
          onClick={() => onFullChange(!full)}
          className="-ml-1.5 mt-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)] print:hidden"
          style={{ color: 'var(--accent-text)' }}
        >
          {full ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  )
}
