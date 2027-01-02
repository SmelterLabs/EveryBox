// @vitest-environment jsdom
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { realpath } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { ForwardedFiles } from '../src/main/mail/forwarded-files'
import { SyncManager } from '../src/main/mail/sync-manager'
import { SecretStore } from '../src/main/security/secrets'
import { Composer } from '../src/renderer/src/components/Composer'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ComposerAttachment, Message } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ACCOUNT: Account = {
  id: 'acc-1',
  provider: 'gmail',
  name: 'Work',
  email: 'alex@example.com',
  color: '#3b82f6',
  icon: 'briefcase',
  signatureHtml: '',
  signatureEnabled: false,
  isEnabled: true,
  isDemo: true,
  calendarEnabled: false,
  syncStatus: 'idle'
}

const SETTINGS: AppSettings = {
  theme: 'dark',
  uiTheme: 'everybox',
  matchSystemTheme: false,
  lightTheme: 'light',
  darkTheme: 'dark',
  defaultReplyAll: false,
  undoSendSeconds: 5,
  gmailCheckSeconds: 15,
  ai: {
    provider: 'unconfigured',
    localOpenAiUrl: '',
    localOpenAiModel: '',
    ollamaUrl: '',
    ollamaModel: '',
    lmStudioUrl: '',
    lmStudioModel: '',
    anthropicModel: '',
    geminiModel: '',
    openaiModel: '',
    responseLanguage: 'auto'
  },
  privacy: {
    blockRemoteImages: true,
    stripTrackingPixels: true,
    trustedImageSenders: []
  },
  mcp: {
    enabled: false,
    hiddenAccountIds: [],
    hiddenFolders: [],
    hiddenSenders: []
  }
}

describe('Composer Discard + Undo preserves forwarded-file attachments without further edits', () => {
  let dir: string
  let db: GlassmailDB
  let container: HTMLDivElement
  let root: Root
  let forwardedFiles: ForwardedFiles

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-discard-undo-'))
    db = new GlassmailDB(dir)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    forwardedFiles?.cancelPendingReleases()
    await act(async () => {
      root.unmount()
    })
    container.remove()
    db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('re-authorizes kept forwarded-files attachments immediately on Undo so delayed cleanup never deletes them when left unedited', async () => {
    db.upsertAccount(ACCOUNT)

    const forwardedDir = join(dir, 'forwarded-files')
    const hashDir = join(forwardedDir, 'abcdef0123456789')
    mkdirSync(hashDir, { recursive: true })
    const keptFile = join(hashDir, 'report.pdf')
    writeFileSync(keptFile, 'pdf-bytes')
    const realKeptFile = await realpath(keptFile)

    const threadId = `${ACCOUNT.id}|conv-1`
    const draftMsg: Message = {
      id: `${ACCOUNT.id}|draft-remote-1`,
      accountId: ACCOUNT.id,
      threadId,
      remoteId: 'draft-remote-1',
      from: { name: 'Work', email: 'alex@example.com' },
      to: [{ name: 'Jordan', email: 'jordan@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Fwd: Quarterly report',
      snippet: 'See attached',
      bodyText: 'See attached',
      bodyHtml: '<p>See attached</p>',
      date: Date.now(),
      isRead: true,
      isStarred: false,
      isDraft: true,
      isSent: false,
      folderRole: 'drafts',
      folderName: 'Drafts',
      labels: ['DRAFT'],
      category: 'people',
      hasAttachments: true,
      attachments: [],
      trackersBlocked: 0
    }
    db.upsertMessageAndThread(draftMsg, 'conv-1')
    db.authorizeDraftAttachmentPaths(`draft:${threadId}`, ACCOUNT.id, [realKeptFile])

    const authorizedLocalAttachmentPaths = new Set<string>()
    forwardedFiles = new ForwardedFiles(db, forwardedDir, async () => ({ ok: false, error: 'unused' }))
    const syncManager = new SyncManager(db, new SecretStore(dir), vi.fn())
    syncManager.setOnDraftAttachmentPathsCleared(async (paths) => {
      for (const p of paths) {
        const resolved = await realpath(p).catch(() => null)
        if (resolved && resolved === p) authorizedLocalAttachmentPaths.add(resolved)
      }
      // Short grace period in test to simulate leaving the undone draft open past the 15s cleanup
      forwardedFiles.scheduleReleaseOrphaned(paths, 50)
    })

    const saveAutosaveSpy = vi.fn(
      async (input: { draftKey: string; accountId: string; attachments?: ComposerAttachment[] }) => {
        const localPaths = (input.attachments || [])
          .map((a) => a.localPath)
          .filter((p): p is string => Boolean(p && (authorizedLocalAttachmentPaths.has(p) || db.isDraftAttachmentPathAuthorized(p))))
        db.replaceDraftAttachmentPaths(`autosave:${input.draftKey}`, input.accountId, localPaths)
        return { ok: true, id: `autosave:${input.draftKey}`, updatedAt: Date.now() }
      }
    )

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      discardDraft: (accountId: string, draftRemoteId: string) => syncManager.discardDraft(accountId, draftRemoteId),
      saveComposerAutosave: saveAutosaveSpy,
      getComposerAutosave: vi.fn(async () => null),
      deleteComposerAutosave: vi.fn(async () => ({ ok: true })),
      listSnippets: vi.fn(async () => []),
      searchContacts: vi.fn(async () => []),
      listAccounts: vi.fn(async () => [ACCOUNT]),
      getMailboxCounts: vi.fn(async () => ({})),
      listThreads: vi.fn(async () => []),
      listFolders: vi.fn(async () => []),
      listTodayEvents: vi.fn(async () => [])
    }

    let undoFn: (() => Promise<void> | void) | undefined
    const showToast = vi.fn((label: string, onUndo?: () => Promise<void> | void) => {
      if (label === 'Draft discarded') undoFn = onUndo
    })

    useAppStore.setState({
      accounts: [ACCOUNT],
      settings: SETTINGS,
      showToast: showToast as never,
      refreshAll: vi.fn(async () => undefined) as never,
      composer: {
        open: true,
        minimized: false,
        mode: 'forward',
        accountId: ACCOUNT.id,
        to: 'jordan@example.com',
        cc: '',
        bcc: '',
        subject: 'Fwd: Quarterly report',
        body: 'See attached',
        bodyHtml: '<p>See attached</p>',
        replyToThreadId: threadId,
        draftThreadId: threadId,
        draftRemoteId: 'draft-remote-1',
        attachments: [
          {
            id: 'att-fwd-1',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            size: 9,
            localPath: realKeptFile
          }
        ]
      }
    })

    await act(async () => {
      root.render(React.createElement(Composer))
    })

    // 1. Click Discard draft
    const discardBtn = container.querySelector<HTMLButtonElement>('button[title="Discard draft"]')
    expect(discardBtn).not.toBeNull()
    await act(async () => {
      discardBtn!.click()
    })
    expect(typeof undoFn).toBe('function')

    // 2. Click Undo and make NO further edits in the reopened composer
    await act(async () => {
      await undoFn!()
    })

    // Autosave ran immediately on Undo without any edit, re-authorizing the path in SQLite
    expect(saveAutosaveSpy).toHaveBeenCalled()
    expect(db.isDraftAttachmentPathAuthorized(realKeptFile)).toBe(true)

    // 3. Wait past the delayed forwarded-files cleanup window with zero edits
    await new Promise((r) => setTimeout(r, 150))

    // Kept forwarded file is STILL on disk and authorized, and composer still carries it
    expect(existsSync(realKeptFile)).toBe(true)
    expect(db.isDraftAttachmentPathAuthorized(realKeptFile)).toBe(true)
    expect(useAppStore.getState().composer.open).toBe(true)
    expect(useAppStore.getState().composer.attachments?.[0]?.localPath).toBe(realKeptFile)
  })
})
