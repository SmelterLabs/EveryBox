import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const outlookMock = vi.hoisted(() => ({
  calls: [] as string[],
  delayMs: 0,
  mutatePromise: null as Promise<void> | null,
  stops: null as null | ((db: import('../src/main/db/database').GlassmailDB) => void)
}))

vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()),
  syncOutlookComAccount: async (account: { id: string }, db: import('../src/main/db/database').GlassmailDB) => {
    outlookMock.calls.push(account.id)
    if (outlookMock.stops) {
      outlookMock.stops(db)
      throw new Error('Classic Outlook did not finish within 120 seconds.')
    }
    if (outlookMock.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, outlookMock.delayMs))
    }
    return { synced: 0 }
  },
  mutateOutlookComMessages: async () => {
    if (outlookMock.mutatePromise) {
      await outlookMock.mutatePromise
    }
    return { ok: true }
  }
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  BACKGROUND_SYNC_INTERVAL_MS,
  BACKGROUND_SYNC_MIN_GAP_MS,
  SyncManager
} from '../src/main/mail/sync-manager'
import { WindowRefreshTracker, type WindowVisibilityLike } from '../src/main/window-refresh'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account } from '../src/shared/types'

const secrets = {
  get: () => null,
  has: () => false
} as unknown as SecretStore

describe('SyncManager background cadence guard', () => {
  let dir: string
  let db: GlassmailDB
  let manager: SyncManager

  beforeEach(() => {
    vi.useFakeTimers()
    outlookMock.calls = []
    outlookMock.delayMs = 0
    outlookMock.mutatePromise = null
    dir = mkdtempSync(join(tmpdir(), 'everybox-bg-sync-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'outlook-1',
      provider: 'outlook-local',
      name: 'Work Outlook',
      email: 'work@example.com',
      color: '#3B82F6',
      isEnabled: true,
      imapHost: 'work@example.com'
    } as Account)
    manager = new SyncManager(db, secrets, () => undefined)
  })

  afterEach(() => {
    manager.stop()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('keeps min-gap below the background loop interval with headroom', () => {
    expect(BACKGROUND_SYNC_MIN_GAP_MS).toBeLessThan(BACKGROUND_SYNC_INTERVAL_MS)
    expect(BACKGROUND_SYNC_INTERVAL_MS - BACKGROUND_SYNC_MIN_GAP_MS).toBeGreaterThanOrEqual(10_000)
  })

  it('syncs non-push accounts on every 45s tick even when each sync takes several seconds', async () => {
    outlookMock.delayMs = 5_000
    manager.startBackgroundLoop()

    // Startup sync kicks off at 1.2s and finishes at 6.2s
    await vi.advanceTimersByTimeAsync(7_000)
    expect(outlookMock.calls).toHaveLength(1)

    // Tick 1 at 45s (38.8s after lastSyncAt >= 30s min-gap) -> must run, not skip
    await vi.advanceTimersByTimeAsync(45_000)
    expect(outlookMock.calls).toHaveLength(2)

    // Tick 2 at 90s (40s after tick 1 finished) -> must run again
    await vi.advanceTimersByTimeAsync(45_000)
    expect(outlookMock.calls).toHaveLength(3)

    // Tick 3 at 135s -> must run again
    await vi.advanceTimersByTimeAsync(45_000)
    expect(outlookMock.calls).toHaveLength(4)
  })

  it('skips non-forced sync inside the min-gap window and honors forced syncs', async () => {
    await manager.syncAllAccounts(true)
    expect(outlookMock.calls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(BACKGROUND_SYNC_MIN_GAP_MS - 1_000)
    await manager.syncAllAccounts(false)
    expect(outlookMock.calls).toHaveLength(1)

    // Forced sync bypasses the min-gap window
    await manager.syncAllAccounts(true)
    expect(outlookMock.calls).toHaveLength(2)

    // Once the min-gap elapses, non-forced sync proceeds
    await vi.advanceTimersByTimeAsync(BACKGROUND_SYNC_MIN_GAP_MS)
    await manager.syncAllAccounts(false)
    expect(outlookMock.calls).toHaveLength(3)
  })

  it('shows what came in before a sync was stopped', async () => {
    outlookMock.stops = (store) =>
      store.upsertMessageAndThread(
        {
          id: 'outlook-1|e1', accountId: 'outlook-1', threadId: 'outlook-1|t1', remoteId: 'e1', from: { name: '', email: 'pat@example.org' }, to: [], cc: [], bcc: [],
          subject: 'New', snippet: '', bodyText: 'x', bodyHtml: '', date: Date.now(), isRead: false, isStarred: false, isDraft: false, isSent: false,
          folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', hasAttachments: false, attachments: [], trackersBlocked: 0
        },
        't1'
      )
    const topics: string[] = []
    const synced: string[] = []
    manager = new SyncManager(db, secrets, (t) => topics.push(...(t || [])), (ids) => synced.push(...ids))
    expect(await manager.syncAccount('outlook-1')).toMatchObject({ ok: false })
    outlookMock.stops = null
    expect(topics).toEqual(expect.arrayContaining(['threads', 'counts']))
    expect(synced).toEqual(['outlook-1|t1'])
  })

  it('still respects error backoff and pending remote mutations on non-forced syncs', async () => {
    const now = Date.now()
    db.updateAccountSyncState('outlook-1', 'error', 'Transient COM failure', now + 120_000, 2)

    await manager.syncAllAccounts(false)
    expect(outlookMock.calls).toHaveLength(0)

    // Clear error backoff and verify pendingRemoteMutations still pauses non-forced sync
    db.updateAccountSyncState('outlook-1', 'idle')
    await vi.advanceTimersByTimeAsync(BACKGROUND_SYNC_MIN_GAP_MS + 1_000)

    let releaseMutation!: () => void
    outlookMock.mutatePromise = new Promise<void>((resolve) => {
      releaseMutation = resolve
    })
    const mutationPromise = manager.syncThreadMutationToRemote(
      ['outlook-1|thread-1'],
      'archive',
      undefined,
      [
        {
          threadId: 'outlook-1|thread-1',
          accountId: 'outlook-1',
          folderRole: 'inbox',
          messageRemoteIds: ['entry-1']
        }
      ]
    )

    // While the remote mutation is in flight, non-forced sync skips the account
    await manager.syncAllAccounts(false)
    expect(outlookMock.calls).toHaveLength(0)

    releaseMutation()
    outlookMock.mutatePromise = null
    await mutationPromise

    // After the mutation completes, non-forced sync runs normally
    await manager.syncAllAccounts(false)
    expect(outlookMock.calls).toHaveLength(1)
  })
})

describe('WindowRefreshTracker', () => {
  function makeWin(state: { destroyed?: boolean; minimized?: boolean; visible?: boolean }): WindowVisibilityLike {
    return {
      isDestroyed: () => Boolean(state.destroyed),
      isMinimized: () => Boolean(state.minimized),
      isVisible: () => state.visible !== false
    }
  }

  it('does not trigger a catch-up when updates happen while the window is visible', () => {
    const tracker = new WindowRefreshTracker()
    const win = makeWin({ visible: true, minimized: false })

    tracker.recordBroadcast(win)
    expect(tracker.hasPendingCatchUp()).toBe(false)
    expect(tracker.consumeCatchUp(win)).toBe(false)
  })

  it('triggers a single catch-up after an update occurs while minimized or hidden', () => {
    const tracker = new WindowRefreshTracker()
    const state = { visible: true, minimized: true, destroyed: false }
    const win = makeWin(state)

    tracker.recordBroadcast(win)
    expect(tracker.hasPendingCatchUp()).toBe(true)
    // Still minimized: do not consume yet
    expect(tracker.consumeCatchUp(win)).toBe(false)
    expect(tracker.hasPendingCatchUp()).toBe(true)

    // Restored: consume once, then no redundant fetches on subsequent show/focus events
    state.minimized = false
    expect(tracker.consumeCatchUp(win)).toBe(true)
    expect(tracker.hasPendingCatchUp()).toBe(false)
    expect(tracker.consumeCatchUp(win)).toBe(false)

    // Hidden (not visible): also schedules one catch-up when shown again
    state.visible = false
    tracker.recordBroadcast(win)
    expect(tracker.consumeCatchUp(win)).toBe(false)
    state.visible = true
    expect(tracker.consumeCatchUp(win)).toBe(true)
    expect(tracker.consumeCatchUp(win)).toBe(false)
  })

  it('resets cleanly when the window closes', () => {
    const tracker = new WindowRefreshTracker()
    const win = makeWin({ minimized: true, visible: true })

    tracker.recordBroadcast(win)
    expect(tracker.hasPendingCatchUp()).toBe(true)
    tracker.reset()
    expect(tracker.hasPendingCatchUp()).toBe(false)
  })
})
