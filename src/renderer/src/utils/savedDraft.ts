import type { Message, ThreadDetail, ThreadSummary } from '../../../shared/types'
import { draftSendKey, useAppStore } from '../store/useAppStore'
import { isComposerBodyEmpty } from './composerHtml'
import { isOpenDraft } from './messageFolder'
import { messageToAnswer } from './replyHelper'
import { plainTextToSafeHtml } from './sanitizeHtml'

/** What the composer opens with to edit a saved draft. */
export function draftComposerState(thread: ThreadDetail, draft: Message) {
  const isReply = thread.messages.length > 1
  return {
    mode: (isReply ? 'reply' : 'new') as 'reply' | 'new',
    accountId: thread.accountId,
    to: draft.to.map((p) => p.email).filter(Boolean).join(', '),
    cc: draft.cc.map((p) => p.email).filter(Boolean).join(', '),
    bcc: draft.bcc.map((p) => p.email).filter(Boolean).join(', '),
    subject: draft.subject || thread.subject,
    body: draft.bodyText || '',
    bodyHtml: draft.bodyHtml || undefined,
    replyToThreadId: isReply ? thread.id : undefined,
    replyToMessageId: isReply ? messageToAnswer(thread.messages)?.messageIdHeader : undefined,
    draftThreadId: isReply ? undefined : thread.id,
    draftRemoteId: draft.remoteId,
    attachments: draft.attachments
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        localPath: a.localPath,
        remoteMessageId: draft.remoteId,
        remoteAttachmentId: a.remoteAttachmentId
      }))
  }
}

/** Sends a saved draft exactly as it is stored, without opening the composer. */
export function sendSavedDraft(thread: ThreadDetail, draft: Message): void {
  const { composer, draftSends, settings, openComposer, openConfirm, queueSendWithUndo, restoreComposer, showToast } =
    useAppStore.getState()
  if (draftSends[draftSendKey(thread.accountId, draft.remoteId)]) return
  if (composer.open && composer.draftRemoteId === draft.remoteId && composer.accountId === thread.accountId) {
    // Its newer text is in the composer; sending the stored copy as well would send two versions
    restoreComposer()
    showToast('This draft is open for editing. Send it from there.', undefined, 4000)
    return
  }

  const stored = draftComposerState(thread, draft)
  const addresses = (people: Message['to']): string[] => people.map((p) => p.email.trim()).filter((e) => e.includes('@'))
  const to = addresses(draft.to)
  if (to.length === 0) {
    openComposer(stored)
    showToast('Add a recipient before sending', undefined, 3000)
    return
  }
  const subject = stored.subject || '(No subject)'
  const send = (): void =>
    queueSendWithUndo(
      {
        accountId: thread.accountId,
        to,
        cc: addresses(draft.cc),
        bcc: addresses(draft.bcc),
        subject,
        bodyHtml: draft.bodyHtml || plainTextToSafeHtml(draft.bodyText || ''),
        bodyText: draft.bodyText || '',
        threadId: stored.replyToThreadId,
        replyToMessageId: stored.replyToMessageId,
        draftThreadId: stored.draftThreadId,
        draftRemoteId: draft.remoteId,
        attachments: stored.attachments
      },
      null,
      settings?.undoSendSeconds ?? 5
    )

  if (
    isComposerBodyEmpty(draft.bodyHtml, draft.bodyText) &&
    !/^\s*fwd:/i.test(subject) &&
    stored.attachments.length === 0
  ) {
    openConfirm({
      title: 'Send this message without any text?',
      description: 'You have not written anything in the message yet.',
      confirmLabel: 'Send without text',
      cancelLabel: 'Cancel',
      onConfirm: send
    })
    return
  }
  send()
}

/** Double-click in a list: a draft opens for writing in its own window, any other conversation for reading. */
export async function openThreadRow(row: ThreadSummary): Promise<void> {
  // In Sent, a conversation that also holds a draft is there for what was sent
  if (row.folderRole === 'drafts' && useAppStore.getState().activeMailbox !== 'sent') {
    const thread = await window.glassmail.getThread(row.id)
    const draft = thread && [...thread.messages].reverse().find(isOpenDraft)
    if (thread && draft) {
      useAppStore.getState().openComposer({ ...draftComposerState(thread, draft), popout: true })
      return
    }
  }
  void window.glassmail.openThreadWindow(row.id)
}
