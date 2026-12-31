import React from 'react'
import { Loader2, Send } from 'lucide-react'
import type { Message, ThreadDetail } from '../../../shared/types'
import { draftSendKey, useAppStore } from '../store/useAppStore'
import { draftComposerState, sendSavedDraft } from '../utils/savedDraft'

interface Look {
  className: string
  style: React.CSSProperties
}

interface DraftSendControlsProps {
  thread: ThreadDetail
  draft: Message
  editLabel: string
  /** The "Unsent Draft" label, where the look shows one */
  pill?: Look
  primary: Look
  secondary: Look
  iconSize?: number
}

/** Send and edit buttons of a saved draft. While it is on its way they show that instead, so it cannot go out twice. */
export const DraftSendControls: React.FC<DraftSendControlsProps> = ({
  thread,
  draft,
  editLabel,
  pill,
  primary,
  secondary,
  iconSize = 11
}) => {
  const key = draftSendKey(thread.accountId, draft.remoteId)
  const sending = useAppStore((s) => s.draftSends[key])

  if (sending) {
    return (
      <>
        <span {...primary} role="status">
          <Loader2 size={iconSize} className="animate-spin" />
          Sending…
        </span>
        {sending === 'waiting' && (
          <button
            type="button"
            {...secondary}
            onClick={() => useAppStore.getState().cancelDraftSend(key)}
            title="Stop sending and keep the draft"
          >
            Undo
          </button>
        )}
      </>
    )
  }

  return (
    <>
      {pill && <span {...pill}>Unsent Draft</span>}
      {draft.to.some((p) => p.email?.includes('@')) && (
        <button type="button" {...primary} onClick={() => sendSavedDraft(thread, draft)} title="Send this draft as it is">
          <Send size={iconSize} />
          Send Draft
        </button>
      )}
      <button
        type="button"
        {...secondary}
        onClick={() => useAppStore.getState().openComposer(draftComposerState(thread, draft))}
        title="Open the draft to change it before sending"
      >
        {editLabel}
      </button>
    </>
  )
}
