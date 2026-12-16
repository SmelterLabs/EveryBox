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

/**
 * Coalesces granular `glassmail:data-updated` topic notifications within a short debounce window
 * so bursty main-process updates produce a single IPC broadcast with the union of affected topics.
 */
export class DataUpdateBroadcaster {
  private timer: NodeJS.Timeout | null = null
  private pendingTopics = new Set<DataUpdateTopic>()

  constructor(
    private readonly onEmit: (payload: DataUpdatedPayload) => void,
    private readonly debounceMs = 150
  ) {}

  schedule(topics?: DataUpdateTopic | readonly DataUpdateTopic[]): void {
    if (!topics || (Array.isArray(topics) && topics.length === 0)) {
      for (const topic of ALL_DATA_UPDATE_TOPICS) {
        this.pendingTopics.add(topic)
      }
    } else if (typeof topics === 'string') {
      this.pendingTopics.add(topics)
    } else {
      for (const topic of topics) {
        this.pendingTopics.add(topic)
      }
    }

    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      const payload: DataUpdatedPayload = {
        topics: Array.from(this.pendingTopics)
      }
      this.pendingTopics.clear()
      this.onEmit(payload)
    }, this.debounceMs)
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pendingTopics.clear()
  }
}
