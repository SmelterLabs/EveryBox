import { configureRegion } from '../../../shared/region'
import React, { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  normalizeDataUpdateTopics,
  notifyDataUpdateTopics,
  preserveRefIfEqual,
  useAppStore,
  type DataUpdatePayload,
  type DataUpdateTopic
} from '../store/useAppStore'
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
    composerOpen,
    composerMinimized,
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
  } = useAppStore(
    useShallow((s) => ({
      settings: s.settings,
      accounts: s.accounts,
      selectedThread: s.selectedThread,
      composerOpen: s.composer.open,
      composerMinimized: Boolean(s.composer.minimized),
      confirmDialog: s.confirmDialog,
      toast: s.toast,
      selectThread: s.selectThread,
      openComposer: s.openComposer,
      archiveThreads: s.archiveThreads,
      deletePopoutThread: s.deletePopoutThread,
      snoozeThreads: s.snoozeThreads,
      toggleStarThread: s.toggleStarThread,
      toggleReadThread: s.toggleReadThread,
      closeConfirm: s.closeConfirm,
      performUndo: s.performUndo
    }))
  )

  const [loaded, setLoaded] = useState(false)
  const lastFingerprintRef = useRef<string | null>(null)
  const hasThreadStateApiRef = useRef(false)

  useEffect(() => {
    let active = true
    let refreshInFlight = false
    let pendingTopics: Set<DataUpdateTopic> | 'all' | null = null
    lastFingerprintRef.current = null
    hasThreadStateApiRef.current = false

    const applyStorePatchIfChanged = (candidates: Record<string, unknown>) => {
      const current = useAppStore.getState() as unknown as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      let changed = false
      for (const key of Object.keys(candidates)) {
        const nextVal = candidates[key]
        const prevVal = current[key]
        const resolved = preserveRefIfEqual(prevVal, nextVal)
        if (!Object.is(resolved, prevVal)) {
          patch[key] = resolved
          changed = true
        }
      }
      if (changed) {
        useAppStore.setState(patch as Partial<ReturnType<typeof useAppStore.getState>>)
      }
    }

    const loadInitialState = async () => {
      const [
        nextSettings,
        nextAccounts,
        nextFolders,
        nextSnippets,
        nextPreDrafts,
        nextVoices,
        initialThreadState
      ] = await Promise.all([
        window.glassmail.getSettings(),
        window.glassmail.listAccounts(),
        window.glassmail.listFolders(),
        window.glassmail.listSnippets(),
        window.glassmail.listPreDrafts(),
        window.glassmail.listVoiceProfiles(),
        window.glassmail.getThreadState ? window.glassmail.getThreadState(threadId) : Promise.resolve(null)
      ])
      if (!active) return
      if (initialThreadState && typeof initialThreadState.fingerprint === 'string') {
        hasThreadStateApiRef.current = true
        lastFingerprintRef.current = initialThreadState.fingerprint
      }
      configureRegion(nextSettings, window.glassmail.systemLocale)
      document.documentElement.setAttribute('data-theme', nextSettings.theme)
      document.documentElement.setAttribute('data-ui-theme', nextSettings.uiTheme || 'everybox')
      applyStorePatchIfChanged({
        settings: nextSettings,
        accounts: nextAccounts,
        folders: nextFolders,
        snippets: nextSnippets,
        preDrafts: nextPreDrafts,
        voiceProfiles: nextVoices
      })

      await selectThread(threadId)
      if (active) setLoaded(true)
    }

    const processTopicsBatch = async (batch: Set<DataUpdateTopic> | 'all') => {
      const wantSettings = batch === 'all' || batch.has('settings')
      const wantAccounts = batch === 'all' || batch.has('accounts') || batch.has('mail')
      const wantFolders = batch === 'all' || batch.has('folders') || batch.has('mail')
      const wantSnippets = batch === 'all' || batch.has('snippets') || batch.has('settings')
      const wantPreDrafts = batch === 'all' || batch.has('predrafts')
      const wantVoices = batch === 'all' || batch.has('profiles') || batch.has('settings')
      const wantThreadCheck = batch === 'all' || batch.has('threads') || batch.has('mail')

      if (
        !wantSettings &&
        !wantAccounts &&
        !wantFolders &&
        !wantSnippets &&
        !wantPreDrafts &&
        !wantVoices &&
        !wantThreadCheck
      ) {
        if (batch.has('calendar')) {
          notifyDataUpdateTopics(batch)
        }
        return
      }

      const patch: Record<string, unknown> = {}
      const tasks: Promise<void>[] = []

      if (wantSettings) {
        tasks.push(
          window.glassmail.getSettings().then((nextSettings) => {
            if (!active) return
            configureRegion(nextSettings, window.glassmail.systemLocale)
            document.documentElement.setAttribute('data-theme', nextSettings.theme)
            document.documentElement.setAttribute('data-ui-theme', nextSettings.uiTheme || 'everybox')
            patch.settings = nextSettings
          })
        )
      }
      if (wantAccounts) {
        tasks.push(
          window.glassmail.listAccounts().then((nextAccounts) => {
            patch.accounts = nextAccounts
          })
        )
      }
      if (wantFolders) {
        tasks.push(
          window.glassmail.listFolders().then((nextFolders) => {
            patch.folders = nextFolders
          })
        )
      }
      if (wantSnippets) {
        tasks.push(
          window.glassmail.listSnippets().then((nextSnippets) => {
            patch.snippets = nextSnippets
          })
        )
      }
      if (wantPreDrafts) {
        tasks.push(
          window.glassmail.listPreDrafts().then((nextPreDrafts) => {
            patch.preDrafts = nextPreDrafts
          })
        )
      }
      if (wantVoices) {
        tasks.push(
          window.glassmail.listVoiceProfiles().then((nextVoices) => {
            patch.voiceProfiles = nextVoices
          })
        )
      }

      let shouldReloadThreadBody = false
      let threadDeleted = false
      if (wantThreadCheck) {
        if (window.glassmail.getThreadState) {
          tasks.push(
            window.glassmail.getThreadState(threadId).then((nextState) => {
              if (nextState && typeof nextState.fingerprint === 'string') {
                hasThreadStateApiRef.current = true
                const curSelected = useAppStore.getState().selectedThread
                if (
                  nextState.fingerprint !== lastFingerprintRef.current ||
                  !curSelected ||
                  curSelected.id !== threadId
                ) {
                  lastFingerprintRef.current = nextState.fingerprint
                  shouldReloadThreadBody = true
                }
              } else if (hasThreadStateApiRef.current) {
                lastFingerprintRef.current = null
                threadDeleted = true
              } else {
                shouldReloadThreadBody = true
              }
            })
          )
        } else {
          shouldReloadThreadBody = true
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks)
      }
      if (!active) return

      if (Object.keys(patch).length > 0) {
        applyStorePatchIfChanged(patch)
      }

      if (threadDeleted) {
        useAppStore.setState({ selectedThreadId: null, selectedThread: null })
      } else if (shouldReloadThreadBody) {
        const detail = await window.glassmail.getThread(threadId)
        if (!active) return
        useAppStore.setState({ selectedThreadId: detail ? threadId : null, selectedThread: detail })
        if (!wantPreDrafts) {
          const nextPreDrafts = await window.glassmail.listPreDrafts()
          if (active) applyStorePatchIfChanged({ preDrafts: nextPreDrafts })
        }
      }
      if (!active) return
      if (batch === 'all' || batch.has('calendar') || batch.has('threads') || batch.has('mail')) {
        notifyDataUpdateTopics(batch)
      }
    }

    const drainTopicQueue = async () => {
      if (refreshInFlight) return
      refreshInFlight = true
      try {
        while (active && pendingTopics) {
          const batch = pendingTopics
          pendingTopics = null
          await processTopicsBatch(batch)
        }
      } finally {
        refreshInFlight = false
      }
    }

    void loadInitialState()
    const unsub = window.glassmail.onDataUpdated((payload?: DataUpdatePayload) => {
      const normalized = normalizeDataUpdateTopics(payload)
      if (pendingTopics === 'all' || normalized === 'all') {
        pendingTopics = 'all'
      } else if (!pendingTopics) {
        pendingTopics = new Set(normalized)
      } else {
        for (const t of normalized) pendingTopics.add(t)
      }
      void drainTopicQueue()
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

      if (e.key === 'Escape' && !composerOpen && !confirmDialog && !inInput) {
        e.preventDefault()
        window.close()
        return
      }

      if (
        inInput ||
        hasBlockingOverlay({
          composerOpen,
          composerMinimized,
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
        void archiveThreads([selectedThread.id], { isPopout: true })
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
    composerOpen,
    composerMinimized,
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
