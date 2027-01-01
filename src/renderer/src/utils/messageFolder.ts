// One implementation for desktop and phone lives in the shared package
export {
  arrangeConversation,
  folderDisplayName,
  getMessageFolderIndicator,
  isLocalOnlyDraft,
  isOpenDraft,
  LOCAL_ONLY_DRAFT_LABEL,
  LOCAL_ONLY_DRAFT_TOOLTIP,
  latestMessageIndex,
  shouldExpandQuotedByDefault,
  type MessageFolderIndicator,
  type ReaderFolderView
} from '../../../../packages/shared/src/message-folder'
