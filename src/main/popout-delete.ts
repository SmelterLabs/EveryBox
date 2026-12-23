import type { DeletedThreadFolder, Folder } from '../shared/types'

interface PopoutWindow {
  isDestroyed(): boolean
  close(): void
  webContents: unknown
}

interface UndoWindow {
  isDestroyed(): boolean
  webContents: { send(channel: string, payload: unknown): void }
}

/**
 * Closes the pop-out window that asked, after its conversation was deleted. Undo cannot live in
 * a window that is going away, so the original folder is handed to the main window, which shows
 * the Undo toast. The main window is never shown, restored or focused for this. Only a pop-out
 * can ask, and only about the conversation it holds.
 */
export function closeThreadWindowAfterDelete(opts: {
  threadWindows: ReadonlyMap<string, PopoutWindow>
  mainWindow: UndoWindow | null
  sender: unknown
  deleted: unknown
  allowedRoles: ReadonlySet<Folder['role']>
}): boolean {
  const entry = [...opts.threadWindows].find(([, win]) => !win.isDestroyed() && win.webContents === opts.sender)
  if (!entry) return false
  const [threadId, win] = entry
  const deleted = opts.deleted as Partial<DeletedThreadFolder> | null | undefined
  if (
    deleted?.id === threadId &&
    deleted.folderRole &&
    opts.allowedRoles.has(deleted.folderRole) &&
    opts.mainWindow &&
    !opts.mainWindow.isDestroyed()
  ) {
    const payload: DeletedThreadFolder = {
      id: threadId,
      folderRole: deleted.folderRole,
      folderName: typeof deleted.folderName === 'string' ? deleted.folderName : undefined
    }
    opts.mainWindow.webContents.send('glassmail:popout-thread-deleted', payload)
  }
  win.close()
  return true
}
