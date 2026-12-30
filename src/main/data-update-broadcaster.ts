import type { DataUpdatedPayload, DataUpdateTopic } from '../shared/types'

export const ALL_DATA_UPDATE_TOPICS: readonly DataUpdateTopic[] = [
  'threads',
  'counts',
  'accounts',
  'folders',
  'calendar',
  'habits',
  'reminders',
  'settings'
]

export interface DataUpdateEmitMeta {
  /**
   * Resolve the coalesced topic list for a specific window/WebContents target.
   * Topics scheduled with `{ excludeSender: target }` are omitted for that target
   * while still being delivered to all other windows.
   */
  topicsForTarget: (target: unknown) => DataUpdateTopic[]
}

export interface SyncFolderBroadcastResult {
  ok?: boolean
  synced?: number
  deleted?: number
  changed?: boolean
}

export function shouldBroadcastSyncFolder(res?: SyncFolderBroadcastResult | null): boolean {
  if (!res) return false
  return Boolean((res.synced ?? 0) > 0 || (res.deleted ?? 0) > 0 || res.changed)
}

/**
 * Only the main window applies optimistic thread/count/folder updates for
 * read/star/move mutations. Pop-out thread windows rely on `glassmail:data-updated`
 * broadcasts to reload their conversation after archive, delete-while-replying,
 * or undo — so never exclude pop-out senders from the broadcast.
 */
export function resolveMutationBroadcastOptions(
  sender: unknown,
  mainWindowWebContents: unknown
): { excludeSender?: unknown } | undefined {
  if (sender && mainWindowWebContents && sender === mainWindowWebContents) {
    return { excludeSender: sender }
  }
  return undefined
}

/**
 * Coalesces granular `glassmail:data-updated` topic notifications within a short debounce window
 * so bursty main-process updates produce a single IPC broadcast with the union of affected topics.
 * Supports optional per-sender exclusion so optimistic mutations in one window notify other
 * windows without echoing redundant reloads back to the originating window.
 */
export class DataUpdateBroadcaster {
  private timer: NodeJS.Timeout | null = null
  private pendingAllTopics = new Set<DataUpdateTopic>()
  private pendingExcludedTopics = new Map<unknown, Set<DataUpdateTopic>>()

  constructor(
    private readonly onEmit: (payload: DataUpdatedPayload, meta: DataUpdateEmitMeta) => void,
    private readonly debounceMs = 150
  ) {}

  schedule(
    topics?: DataUpdateTopic | readonly DataUpdateTopic[],
    opts?: { excludeSender?: unknown }
  ): void {
    const resolved: DataUpdateTopic[] =
      !topics || (Array.isArray(topics) && topics.length === 0)
        ? [...ALL_DATA_UPDATE_TOPICS]
        : typeof topics === 'string'
          ? [topics]
          : [...topics]

    const excludeSender = opts?.excludeSender
    if (excludeSender !== undefined && excludeSender !== null) {
      let bucket = this.pendingExcludedTopics.get(excludeSender)
      if (!bucket) {
        bucket = new Set<DataUpdateTopic>()
        this.pendingExcludedTopics.set(excludeSender, bucket)
      }
      for (const topic of resolved) {
        bucket.add(topic)
      }
    } else {
      for (const topic of resolved) {
        this.pendingAllTopics.add(topic)
      }
    }

    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      const allTopics = new Set(this.pendingAllTopics)
      const excludedEntries = Array.from(this.pendingExcludedTopics.entries()).map(
        ([sender, set]) => [sender, new Set(set)] as const
      )
      this.pendingAllTopics.clear()
      this.pendingExcludedTopics.clear()

      const unionAll = new Set<DataUpdateTopic>(allTopics)
      for (const [, set] of excludedEntries) {
        for (const t of set) unionAll.add(t)
      }

      const topicsForTarget = (target: unknown): DataUpdateTopic[] => {
        if (excludedEntries.length === 0) return Array.from(allTopics)
        const targetTopics = new Set<DataUpdateTopic>(allTopics)
        for (const [sender, set] of excludedEntries) {
          if (sender === target) continue
          for (const t of set) targetTopics.add(t)
        }
        return Array.from(targetTopics)
      }

      this.onEmit({ topics: Array.from(unionAll) }, { topicsForTarget })
    }, this.debounceMs)
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pendingAllTopics.clear()
    this.pendingExcludedTopics.clear()
  }
}
