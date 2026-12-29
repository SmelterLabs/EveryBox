import { configureRegion } from '../../../shared/region'
import React, { useEffect, useState } from 'react'
import { useAppStore } from '../store/useAppStore'
import { ThreadReader } from './ThreadReader'
import { Composer } from './Composer'
import { ConfirmModal } from './ConfirmModal'
import { UndoToast } from './UndoToast'
import { AccountBadge } from './AccountIcon'
import {
  hasBlockingOverlay,
  isEditableKeyboardTarget,
  matchesShortcutAction
} from '../utils/shortcuts'
import { buildReplyComposerState } from '../utils/replyHelper'
import { formatSnoozeLabel, getTomorrowMorningTime } from '../utils/snoozeTime'

export const PopoutThreadWindow: React.FC<{ threadId: string }> = ({ threadId }) => {
  const {
    settings,
    accounts,
    selectedThread,
    composer,
    confirmDialog,
    toast,
    selectThread,
    openComposer,
    archiveThreads,
    deletePopoutThread,
    snoozeThreads,
    toggleStarThread,
    toggleReadThread,
    closeConfirm,
    performUndo
  } = useAppStore()

  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let active = true

    const loadPopoutState = async (isInitial: boolean) => {
      const [nextSettings, nextAccounts, nextFolders, nextSnippets, nextPreDrafts, nextVoices] =
        await Promise.all([
          window.glassmail.getSettings(),
          window.glassmail.listAccounts(),
          window.glassmail.listFolders(),
          window.glassmail.listSnippets(),
          window.glassmail.listPreDrafts(),
          window.glassmail.listVoiceProfiles()
        ])
      if (!active) return
      configureRegion(nextSettings, window.glassmail.systemLocale)
      document.documentElement.setAttribute('data-theme', nextSettings.theme)
      document.documentElement.setAttribute('data-ui-theme', nextSettings.uiTheme || 'everybox')
      useAppStore.setState({
        settings: nextSettings,
        accounts: nextAccounts,
        folders: nextFolders,
        snippets: nextSnippets,
        preDrafts: nextPreDrafts,
        voiceProfiles: nextVoices
      })

      if (isInitial) {
        await selectThread(threadId)
        if (active) setLoaded(true)
      } else {
        const detail = await window.glassmail.getThread(threadId)
        if (!active) return
        useAppStore.setState({ selectedThreadId: detail ? threadId : null, selectedThread: detail })
      }
    }

    void loadPopoutState(true)
    const unsub = window.glassmail.onDataUpdated(() => {
      void loadPopoutState(false)
    })

    return () => {
      active = false
      unsub()
    }
  }, [threadId])

  useEffect(() => {
    document.title = selectedThread?.subject ? `${selectedThread.subject} — EveryBox` : 'EveryBox'
  }, [selectedThread?.subject])

  // Keyboard shortcuts inside pop-out window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const inInput = isEditableKeyboardTarget(e.target)

      if (e.key === 'Escape' && !composer.open && !confirmDialog && !inInput) {
        e.preventDefault()
        window.close()
        return
      }

      if (
        inInput ||
        hasBlockingOverlay({
          composerOpen: composer.open,
          composerMinimized: composer.minimized,
          confirmDialog
        })
      ) {
        return
      }

      const overrides = settings?.shortcuts
      const match = (id: Parameters<typeof matchesShortcutAction>[1]) =>
        matchesShortcutAction(e, id, overrides)

      if (match('undo')) {
        e.preventDefault()
        void performUndo()
        return
      }

      if (!selectedThread) return

      if (match('reply')) {
        e.preventDefault()
        openComposer(
          buildReplyComposerState(selectedThread, 'reply', undefined, {
            outlookPrefixes: settings?.uiTheme === 'outlook-classic'
          })
        )
        return
      }
      if (match('replyAll')) {
        e.preventDefault()
        openComposer(
          buildReplyComposerState(selectedThread, 'replyAll', undefined, {
            outlookPrefixes: settings?.uiTheme === 'outlook-classic'
          })
        )
        return
      }
      if (match('forward')) {
        e.preventDefault()
        openComposer(
          buildReplyComposerState(selectedThread, 'forward', undefined, {
            outlookPrefixes: settings?.uiTheme === 'outlook-classic'
          })
        )
        return
      }
      if (match('archive')) {
        e.preventDefault()
        void archiveThreads([selectedThread.id])
        return
      }
      if (match('permanentDelete')) {
        e.preventDefault()
        void deletePopoutThread({ permanent: true })
        return
      }
      if (match('delete')) {
        e.preventDefault()
        void deletePopoutThread()
        return
      }
      if (match('snooze')) {
        e.preventDefault()
        const until = getTomorrowMorningTime()
        void snoozeThreads([selectedThread.id], until, formatSnoozeLabel(until))
        return
      }
      if (match('star')) {
        e.preventDefault()
        void toggleStarThread(selectedThread.id, selectedThread.isStarred)
        return
      }
      if (match('toggleRead')) {
        e.preventDefault()
        void toggleReadThread(selectedThread.id, selectedThread.isRead)
        return
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    settings,
    selectedThread,
    composer.open,
    composer.minimized,
    confirmDialog,
    openComposer,
    archiveThreads,
    deletePopoutThread,
    snoozeThreads,
    toggleStarThread,
    toggleReadThread,
    performUndo
  ])

  const account = accounts.find((a) => a.id === selectedThread?.accountId)

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden" style={{ background: 'var(--bg-main)' }}>
      {/* Native draggable title bar with space on right for Windows caption buttons */}
      <header
        className="app-drag app-titlebar-right-inset flex h-[36px] shrink-0 items-center gap-2 border-b pl-3.5"
        style={{
          background: 'var(--bg-sidebar)',
          borderColor: 'var(--border-subtle)'
        }}
      >
        {account && <AccountBadge icon={account.icon} color={account.color} size="xs" />}
        <span
          className="min-w-0 flex-1 truncate text-[12.5px] font-medium"
          style={{ color: 'var(--text-primary)' }}
          title={selectedThread?.subject || 'EveryBox'}
        >
          {selectedThread?.subject || (loaded ? 'Email unavailable' : 'Loading email…')}
        </span>
        {account && (
          <span
            className="hidden shrink-0 text-[11px] sm:inline"
            style={{ color: 'var(--text-muted)' }}
          >
            {account.email}
          </span>
        )}
      </header>

      <main className="flex min-h-0 flex-1 overflow-hidden">
        {selectedThread ? (
          <ThreadReader isPopout />
        ) : loaded ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
              This conversation is no longer available.
            </p>
            <button
              type="button"
              onClick={() => window.close()}
              className="rounded-lg px-4 py-1.5 text-[13px] font-medium text-white transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)' }}
            >
              Close Window
            </button>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            Loading…
          </div>
        )}
      </main>

      <Composer />
      <ConfirmModal dialog={confirmDialog} onClose={closeConfirm} />
      {toast && (
        <UndoToast
          toast={toast}
          onUndo={() => {
            void performUndo()
          }}
          positionClassName="bottom-5 left-1/2 -translate-x-1/2"
          className="gap-3 text-[13px] shadow-2xl"
          style={{ background: 'var(--bg-elevated)' }}
        />
      )}
    </div>
  )
}
